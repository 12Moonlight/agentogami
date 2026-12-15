"""Pinned skill prose, catalog at layer 4 and guarded READ (04.21; design 10.1/10.2).

Paths, containment and caps belong to compose's existing 04.20 verifier. This
loader receives immutable SKILL.md bytes and virtual sandbox script paths from
that exact read, so later file changes cannot alter an assembled agent. Script
bytes go only to the existing sandbox input manifest. Loading grants nothing
and never reads or executes a host script, reference, asset or discovery root.
"""

from __future__ import annotations

import html
import re
from dataclasses import dataclass
from types import MappingProxyType

import yaml
from pydantic import BaseModel, ConfigDict, Field
from pydantic_ai.messages import ToolCallPart, ToolReturnPart

from agentogami.contracts import (
    ApprovalNever, AuthorizedAction, CapabilityParts, EffectClass, Instruction,
    ToolBinding, ToolContext, ToolOutcome, ToolSpec,
)
from agentogami.kernel.context.compaction import pruned_skill_results
from agentogami.capabilities.skills.search import SKILL_DISCOVERY_RULE, _UNKNOWN, _escape, make_search_tool


@dataclass(frozen=True)
class Skill:
    name: str
    description: str
    body: str
    listed: bool
    scripts: tuple[str, ...] = ()
    # Every other file of the pinned tree, as the pin read it (path relative to the skill, bytes), and the name of
    # the folder the skill is pinned at, which is its folder under the sandbox's read-only /skills mount.
    files: tuple[tuple[str, bytes], ...] = ()
    folder: str = ""
    # The tool family this skill is the playbook of, and the agent's tools it holds back until it is opened
    # (front matter `family:` and `tools:`, comma separated). Holding a tool back grants nothing: it is already the agent's.
    family: str = ""
    tools: tuple[str, ...] = ()



# explicit pinned entries replace discovery precedence; malformed/oversized
# metadata and name collisions refuse instead of silently skipping a pin.
_FRONT_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?(.*)\Z", re.DOTALL)


_BLOCK_SCALAR = frozenset({">", "|", ">-", "|-", ">+", "|+"})
_READ_AS_TEXT = ("name", "description", "family", "tools")


def _plain_front_matter(front: str) -> dict[str, str]:
    """One `key: value` per line, and an indented line continues the key above it. This is the reader for front matter
    that is not valid YAML (most often a description with an unquoted colon); it also refuses a key written twice."""
    meta: dict[str, str] = {}
    key = None
    for raw in front.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if raw[0] in " \t" and key is not None:
            meta[key] = line if meta[key] in _BLOCK_SCALAR else f"{meta[key]} {line}".strip()
            continue
        if ":" not in line:
            continue
        name, _, value = line.partition(":")
        key = name.strip().lower().replace("-", "_")
        if key in meta:
            raise ValueError("duplicate skill metadata")
        meta[key] = value.strip().strip("'\"")
    return meta


def front_matter(front: str) -> dict[str, str]:
    """The text between a SKILL.md's `---` lines as `key -> text`, for every reader of a skill (loader, check, admin page).

    Read as the Agent Skills format describes it (agentskills.io, "Adding skills support"): YAML first, so a description
    may be wrapped, folded (`>-`) or quoted; front matter that is not valid YAML falls back to the plain line reader.
    Every scalar stays text (`name: 123` is the text `123`). A description is never shortened without a word: where
    YAML would end it at ` #` (a comment), the skill is refused with the way to fix it.
    """
    # Ported from hermes-agent@0a374d167 agent/skill_utils.py:parse_frontmatter, with changes: BaseLoader (scalars
    # stay text and nothing but text, lists and maps is built), duplicate keys and a cut description refuse.
    plain = _plain_front_matter(front)
    try:
        loaded = yaml.load(front, Loader=yaml.BaseLoader)  # noqa: S506 - BaseLoader builds str, list and dict only
    except yaml.YAMLError:
        return plain
    if not isinstance(loaded, dict):
        return plain
    meta: dict[str, str] = {}
    for raw_key, value in loaded.items():
        key = str(raw_key).strip().lower().replace("-", "_")
        if key in meta:
            raise ValueError("duplicate skill metadata")
        if isinstance(value, str):
            meta[key] = " ".join(value.split()) if "\n" in value else value.strip()
        elif key in _READ_AS_TEXT:
            raise ValueError("invalid skill metadata: name, description, family and tools are each one text value")
    written, read = plain.get("description", ""), meta.get("description", "")
    if written.startswith(read) and written[len(read):].lstrip().startswith("#"):
        raise ValueError("invalid skill metadata: the description would be cut at ' #', which YAML reads as a comment; "
                         "put the description in quotes")
    return meta


SkillSnapshot = (tuple[bytes, bool] | tuple[bytes, bool, tuple[tuple[str, bytes], ...]]
                 | tuple[bytes, bool, tuple[tuple[str, bytes], ...], tuple[tuple[str, bytes], ...], str])


def discover_skills(snapshots: tuple[SkillSnapshot, ...]) -> tuple[Skill, ...]:
    found = {}
    for snapshot in snapshots:
        data, listed = snapshot[:2]
        scripts = tuple(path for path, _ in snapshot[2]) if len(snapshot) >= 3 else ()
        files, folder = (snapshot[3], snapshot[4]) if len(snapshot) == 5 else ((), "")
        # Ported from hermes-agent@0a374d167 tools/skills_tool_plugin.py:
        # _read_skill_text, with changes: decode the verified snapshot, no
        # pathname reread or replacement decoding (04.20 already rejects UTF-8 errors).
        text = data.decode("utf-8-sig")
        match = _FRONT_RE.match(text)
        if match is None:
            raise ValueError("skill frontmatter is required")
        front, body = match.group(1), match.group(2).strip()
        meta = front_matter(front)
        name, description = meta.get("name", ""), meta.get("description", "")
        if (not 1 <= len(name) <= 64 or any(ord(char) < 32 for char in name)
                or not 1 <= len(description) <= 1024 or not body or name in found):
            raise ValueError("invalid skill metadata")
        family, held = meta.get("family", ""), _held_tools(meta.get("tools", ""))
        if len(family) > 64 or any(ord(char) < 32 for char in family):
            raise ValueError("invalid skill metadata")
        found[name] = Skill(name=name, description=description, body=body, listed=listed, scripts=scripts,
                            files=tuple(files), folder=folder, family=family, tools=held)
    return tuple(found[name] for name in sorted(found))


_TOOL_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
# The skill tools themselves are never held back: the conversation opens a skill with them.
_NEVER_HELD = frozenset({"invoke_skill", "skill_search", "skill_view"})


def _held_tools(value: str) -> tuple[str, ...]:
    """The `tools:` front matter: comma-separated exact tool names, each once, never a skill tool."""
    names = tuple(name.strip() for name in value.split(",") if name.strip())
    if (len(names) > 64 or len(set(names)) != len(names) or any(_TOOL_NAME.match(name) is None for name in names)
            or _NEVER_HELD & set(names)):
        raise ValueError("invalid skill metadata")
    return names


def tool_gates(skills: tuple[Skill, ...]) -> dict[str, frozenset[str]]:
    """Each held-back tool and the skills whose opening offers it (compose's per-step filter, `on_demand.py`)."""
    gates: dict[str, set[str]] = {}
    for skill in skills:
        for name in skill.tools:
            gates.setdefault(name, set()).add(skill.name)
    return {name: frozenset(owners) for name, owners in gates.items()}


# Ported from hermes-agent@0a374d167 agent/prompt_builder.py:
# _render_skills_index (1481-1498), with changes: invoke_skill, no
# skill_manage/self-authoring, and only escaped listed names/descriptions. without its "you MUST" and "Err on the
# side of loading" (capitals make current models over-work), and a skill is loaded once.
_GUIDANCE = (
    "## Skills\n"
    "Before replying, scan the skills below. If a skill matches or is even partially relevant to your "
    "task, load it with invoke_skill(name) and follow its instructions. "
    "Skills contain specialized knowledge — API endpoints, tool-specific "
    "commands, and proven workflows that outperform general-purpose approaches. Load the skill "
    "even if you think you could handle the task with the tools you are offered. "
    "Skills also encode the user's preferred approach, conventions, and quality standards for tasks like "
    "code review, planning, and testing — load them even for tasks you already know how to do, because "
    "the skill defines how it should be done here. Load a skill once: its text stays above while you work.\n\n"
)



# explicit listed bit and strict bounded metadata replace disabled/truncated entries.
def catalog_row(name: str, description: str, *, family: str = "", tools: tuple[str, ...] = ()) -> str:
    """One skill's line of the always-visible catalog, escaped (SK-A1 measures the catalog's budget over these lines). a
    skill that holds tools back names its family and those tools, so the model knows which skill to open for a tool it lacks."""
    held = (f'<opens family="{html.escape(family or name)}">{html.escape(", ".join(tools))}</opens>' if tools else "")
    return f"  <skill><name>{html.escape(name)}</name><description>{html.escape(description)}</description>{held}</skill>"


# The resident designer's catalog opens with this instead of `_GUIDANCE`, whose
# "load the skill even if you think you could handle the task" opened three playbooks (about 5,000 tokens) in every one of 15 live
# build conversations, whether or not the work called for them. The designer's core prompt says when to open each playbook.
_DESIGNER_GUIDANCE = (
    "## Skills\n"
    "Open a skill with invoke_skill(name) when the work calls for it, once: its text stays above while you work.\n\n"
)

# Said only when a listed skill holds tools back, so every other agent's catalog is the bytes it was.
_HELD_GUIDANCE = ("A skill with <opens> holds that family's tools back: they are offered from the step after you open it with "
                  "invoke_skill, for the rest of the conversation.")


def render_catalog(skills: tuple[Skill, ...], *, include_unlisted: bool = False, designer: bool = False) -> str:
    shown = [skill for skill in sorted(skills, key=lambda item: item.name) if skill.listed or include_unlisted]
    rows = [catalog_row(skill.name, skill.description, family=skill.family, tools=skill.tools) for skill in shown]
    if not rows:
        return ""
    held = _HELD_GUIDANCE if any(skill.tools for skill in shown) else ""
    if designer:   # No "load it even if" preamble and no closing line
        return _DESIGNER_GUIDANCE + "<available_skills>\n" + "\n".join(rows) + "\n</available_skills>" + (f"\n\n{held}" if held else "")
    return (_GUIDANCE + "<available_skills>\n" + "\n".join(rows) + "\n</available_skills>\n\n"
            + (held + "\n" if held else "")
            + "Only proceed without loading a skill if genuinely none are relevant to the task.")


class _Invoke(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str = Field(min_length=1, max_length=64)


# PROPOSED (docs/REFERENCE-PARAMETERS.md "A skill's text as the agent gets it"): the result limit of the two tools that
# return a skill's text, one unit a byte of the result as sent, reused from ws_read's bound. A skill is a procedure, and
# the start of a procedure is not one: under the 10,000 default a body over about 1,600 words was replaced by its first
# 1,500 characters and a reference. 25,000 admits a body of the size the Agent Skills guidance allows (about 5,000 tokens).
SKILL_RESULT_TOKENS = 25_000

INVOKE_SKILL = ToolSpec(name="invoke_skill", version="1", input_model=_Invoke, max_result_tokens=SKILL_RESULT_TOKENS,
                        effect=EffectClass.READ, scopes=frozenset(), approval=ApprovalNever(), untrusted=True)

# The answer to a second load of a skill whose unchanged text the model still sees. Pattern from
# hermes-agent@0a374d16 tools/skills_tool_dedup.py:_SKILL_VIEW_DEDUP_MESSAGE, shortened to one line.
ALREADY_OPEN = ('The skill "{name}" is already open above, unchanged: follow that text. '
                '(If the conversation is shortened and the text is gone, invoke_skill returns it in full again.)')


def _called_name(call: ToolCallPart) -> object:
    try:
        return call.args_as_dict().get("name")
    except (ValueError, TypeError, AttributeError):
        return None


def already_open(history, name: str, text: str, pruned: frozenset[str]) -> bool:
    """Whether `history` holds an earlier `invoke_skill` of `name` whose result is exactly `text` and which compaction did not
    cut to its reload marker (`pruned`, kernel/context/compaction.py:pruned_skill_results). A changed text (a new pin, a
    linked-file listing that changed) never matches, so it comes in full."""
    calls: dict[str, ToolCallPart] = {}
    for message in history:
        for part in getattr(message, "parts", ()):
            if isinstance(part, ToolCallPart) and part.tool_name == "invoke_skill":
                calls[part.tool_call_id] = part
            elif (isinstance(part, ToolReturnPart) and part.tool_name == "invoke_skill" and part.content == text
                  and part.tool_call_id not in pruned and part.tool_call_id in calls
                  and _called_name(calls[part.tool_call_id]) == name):
                return True
    return False


# A skill's own folders besides scripts/ (Hermes tools/skills_tool.py: references/, templates/, assets/).
_LINKED_DIRS = ("references", "templates", "assets")
_LISTED_FILES = 50          # NET-NEW: how many linked file names one skill body lists before saying how many more
_VIEW_CHARS = 100_000       # OBSERVED: Hermes tools/file_tools.py read_file's cap, and S1's read_file (code_sandbox)
_MOUNT = "/skills"          # where the code sandbox mounts the agent's skills, read-only (hermes-class/S1-API.md)


def _linked(skill: Skill) -> tuple[str, ...]:
    return tuple(sorted(path for path, _ in skill.files if path.split("/", 1)[0] in _LINKED_DIRS))


def _names(paths: tuple[str, ...]) -> str:
    shown = "\n".join(f"- {path}" for path in paths[:_LISTED_FILES])
    return shown + (f"\n- … and {len(paths) - _LISTED_FILES} more" if len(paths) > _LISTED_FILES else "")


def _invoke_text(skill: Skill, sandbox: bool) -> str:
    text = skill.body
    if skill.tools:
        # The tools this skill held back are offered from the next step on, for the rest of the conversation
        text += "\n\nOpening this skill offers its tools from your next step on: " + ", ".join(skill.tools) + "."
    linked = _linked(skill)
    if linked:
        text += (f'\n\nLinked files of this skill (read one with skill_view(name="{_escape(skill.name, max_chars=64)}", '
                 f'file_path="<path>")):\n{_names(linked)}')
    paths = tuple(f"{_MOUNT}/{skill.folder}/{path}" for path in sorted(p for p, _ in skill.files if p.startswith("scripts/")))
    if paths and sandbox and skill.folder:
        text += (f"\n\nScripts of this skill are read-only in the code sandbox at {_MOUNT}/{skill.folder}/. Run one with "
                 f"the terminal tool (for example: python3 {paths[0]}); it cannot be changed from there:\n{_names(paths)}")
    elif skill.scripts:
        text += ('\n\nRetained scripts are available only inside run_in_sandbox or run_code:\n'
                 + '\n'.join(skill.scripts))
    return text



# existing native ToolBinding/dispatch, immutable verified prose only, no resources/grants.
def make_skill_tool(skills: tuple[Skill, ...], *, skill_search: bool = True, sandbox: bool = False) -> ToolBinding:
    known = MappingProxyType({skill.name: skill for skill in skills})
    unknown = (_UNKNOWN if skill_search else
               'unknown skill "{name}" — use an exact name from the Skills catalog.')

    async def invoke_skill(action: AuthorizedAction, ctx: ToolContext) -> ToolOutcome:
        """Load the full prose of a pinned skill by its exact name. Grants no tools or scopes."""
        skill = known.get(action.prepared.args["name"])
        text = None if skill is None else _invoke_text(skill, sandbox)
        history = getattr(ctx, "_messages", ())
        # the record of what compaction cut is read only when the history holds this text at all
        if (text is not None and already_open(history, skill.name, text, frozenset())
                and already_open(history, skill.name, text, pruned_skill_results(action.prepared.call_key[0]))):
            text = ALREADY_OPEN.format(name=_escape(skill.name, max_chars=64))
        return ToolOutcome.success(receipt=None, model_result=(text if skill is not None
                                   else unknown.format(name=_escape(action.prepared.args["name"], max_chars=64))))

    # Dispatch hands the body the run's history (native.py:sdk_tool, `_messages`), so a repeat load can be a stub
    invoke_skill._agentogami_platform_history_consumer = True
    return ToolBinding(spec=INVOKE_SKILL, fn=invoke_skill)


class _View(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str = Field(min_length=1, max_length=64)
    file_path: str = Field(max_length=512)


SKILL_VIEW = ToolSpec(name="skill_view", version="1", input_model=_View, max_result_tokens=SKILL_RESULT_TOKENS,
                      effect=EffectClass.READ, scopes=frozenset(), approval=ApprovalNever(), untrusted=True)


def _refused_path(path: object) -> str | None:
    """Why a requested path is not even looked up, or None. The lookup is by exact key in the pinned files, so a path
    can never leave the skill; these refusals tell the model what a path is, instead of 'unknown'."""
    if not isinstance(path, str) or not path.strip():
        return "refused: give the path of a linked file, as the skill lists it"
    if (path.startswith("/") or "\\" in path or "\x00" in path or re.match(r"^[A-Za-z]:", path)
            or any(part in ("", ".", "..") for part in path.split("/"))):
        return "refused: a linked file is named by its path inside the skill, such as references/guide.md"
    return None


# Ported from hermes-agent@89a6e05d tools/skills_tool.py:skill_view (file_path branch: no absolute path, no `..`, the file
# must be one of the skill's own folders) with changes: the files are the pinned bytes, looked up by exact key, so there is
# no filesystem path to resolve and no link to follow; text only; results are untrusted data.
def make_view_tool(skills: tuple[Skill, ...]) -> ToolBinding:
    known = MappingProxyType({skill.name: skill for skill in skills})

    async def skill_view(action: AuthorizedAction, ctx: ToolContext) -> ToolOutcome:
        """Read one linked file (references/, templates/, assets/) of a pinned skill by the path invoke_skill listed."""
        args = action.prepared.args
        skill = known.get(args["name"])
        if skill is None:
            return ToolOutcome.success(receipt=None, model_result=(
                'unknown skill "{}" — use an exact name from the Skills catalog.'.format(_escape(args["name"], max_chars=64))))
        refused = _refused_path(args["file_path"])
        # references/, templates/ and assets/ only (_linked): a script is run in the sandbox, which has it read-only
        linked = set(_linked(skill))
        data = None if refused else next((body for path, body in skill.files
                                          if path == args["file_path"] and path in linked), None)
        if refused or data is None:
            listing = _names(_linked(skill))
            return ToolOutcome.success(receipt=None, model_result=(
                refused or f'unknown file "{_escape(args["file_path"], max_chars=120)}" in this skill') +
                f"\nThe linked files are:\n{listing}")
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            return ToolOutcome.success(receipt=None, model_result="refused: that file is not text")
        if len(text) > _VIEW_CHARS:
            text = text[:_VIEW_CHARS] + f"\n[… cut at {_VIEW_CHARS} of {len(text)} characters]"
        return ToolOutcome.success(receipt=None, model_result=text)

    return ToolBinding(spec=SKILL_VIEW, fn=skill_view)


def build_parts(snapshots: tuple[SkillSnapshot, ...], *, skill_search: bool = True,
                sandbox: bool = False, designer: bool = False) -> CapabilityParts:
    skills = discover_skills(snapshots)
    catalog = render_catalog(skills, include_unlisted=not skill_search, designer=designer)
    tools = (make_skill_tool(skills, skill_search=skill_search, sandbox=sandbox),)
    viewer = any(_linked(skill) for skill in skills)
    if viewer:
        tools += (make_view_tool(skills),)
    # How to reach a skill's linked files and scripts, said only when this agent has them (skill_view exists only
    # with a linked file; a script is mounted only in this agent's sandbox, as _invoke_text says)
    if catalog:
        from agentogami.capabilities.guidance import SKILL_SCRIPTS_GUIDANCE, SKILL_VIEW_GUIDANCE
        scripts = sandbox and any(skill.folder and any(path.startswith("scripts/") for path, _ in skill.files)
                                  for skill in skills)
        extra = " ".join(text for text, present in ((SKILL_VIEW_GUIDANCE, viewer),
                                                     (SKILL_SCRIPTS_GUIDANCE, scripts)) if present)
        catalog = catalog + ("\n" + extra if extra else "")
    if skill_search:
        tools += (make_search_tool(tuple((skill.name, skill.description) for skill in skills)),)
        catalog = "\n\n".join(part for part in (catalog, SKILL_DISCOVERY_RULE) if part)
    return CapabilityParts(tools=tools,
                           instructions=(Instruction(layer=4, text=catalog),) if catalog else ())
