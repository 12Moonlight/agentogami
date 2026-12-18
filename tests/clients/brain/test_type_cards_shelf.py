"""The seven agent-type cards on the shelf: one card per kind of agent that is built from a different set of platform parts.

They wait on the shelf, so no designer loads them until an operator switches them on (Admin, Brain skills) or a maintainer
promotes them. Each card is advice in three short parts (what tends to work, what it is built from, where it went wrong),
held to the same rule as the advice library: no command word, numbered step or checklist. Each names platform parts, never
one designer's own tools or files, so the same card fits either designer. And all seven fit beside the default designer's
own skills within the limits the admin page applies to the whole list. Offline: no model, no database.
"""
from __future__ import annotations

import re

import pytest

from agentogami.capabilities.skills.lint import MAX_DESCRIPTION_CHARS, lint_catalog
from agentogami.capabilities.skills.loader import discover_skills
from agentogami.hosts.skill_check import check_skill_folder
from brain import kernel
from tests.clients.brain.test_advice_cards import CHECKBOX, COMMAND, FIRST_THEN, INSIDER, NUMBERED, QUOTED

SKILLS = kernel.BRAIN_CLIENT / "skills"
SHELF = SKILLS / "shelf"
TYPE_CARDS = ("documents-agent", "notes-and-records-agent", "reports-and-exact-checks", "database-agent",
              "customer-chat-agent", "email-outreach-agent", "scheduled-and-triggered-work")
SECTIONS = ("## What tends to work", "## What it is built from", "## Where it went wrong")
MIN_WORDS, MAX_WORDS = 150, 320
# a designer's own tool or file: a snake_case name, or a file name such as instructions.md or access.yaml
OWN_NAME = re.compile(r"\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b[\w-]+\.(?:md|yaml|yml|py|json)\b")
PRIVATE = re.compile(r"\b(ledger|row \d+|ho\d\d)\b|#\d+", re.IGNORECASE)


def _card(name: str):
    (skill,) = discover_skills((((SHELF / name / "SKILL.md").read_bytes(), True),))
    return skill


def _built_in_names() -> frozenset[str]:
    return frozenset(path.parent.name for path in SKILLS.rglob("SKILL.md") if SHELF not in path.parents)


@pytest.mark.parametrize("name", TYPE_CARDS)
def test_the_type_card_is_on_the_shelf_and_passes_the_check(name):
    report = check_skill_folder(SHELF / name, known_tools=frozenset(kernel.prompt_tool_names()),
                                taken_names=_built_in_names())
    assert report.ok, (name, [finding.as_dict() for finding in report.findings])
    assert _card(name).name == name


@pytest.mark.parametrize("name", TYPE_CARDS)
def test_a_type_card_is_advice_in_three_parts(name):
    skill = _card(name)
    assert skill.description.startswith("Use when "), skill.description
    assert "\n" not in skill.description and len(skill.description) <= MAX_DESCRIPTION_CHARS
    positions = [skill.body.find(heading) for heading in SECTIONS]
    assert -1 not in positions and positions == sorted(positions), (name, positions)
    words = len(skill.body.split())
    assert MIN_WORDS <= words <= MAX_WORDS, (name, words)
    for text in (skill.description, skill.body):
        plain = QUOTED.sub("", text)
        assert not COMMAND.findall(plain), (name, COMMAND.findall(plain))
        assert not FIRST_THEN.search(plain), (name, FIRST_THEN.search(plain).group(0))
        assert not NUMBERED.search(plain), (name, "a numbered step")
        assert not CHECKBOX.search(plain), (name, "a checklist")
        assert not INSIDER.findall(text), (name, INSIDER.findall(text))
        assert not PRIVATE.findall(text), (name, PRIVATE.findall(text))
        # platform parts only: the same card reads true to either designer
        assert not OWN_NAME.findall(text), (name, OWN_NAME.findall(text))


def test_the_seven_fit_beside_the_default_designers_skills():
    """The admin page checks the whole list a designer carries: at most 20 skills, unique names, 8,000 characters."""
    default = [(SKILLS / entry / "SKILL.md").read_bytes() for entry in kernel.P13_PLAYBOOKS]
    cards = [(SHELF / name / "SKILL.md").read_bytes() for name in TYPE_CARDS]
    skills = discover_skills(tuple((raw, True) for raw in (*default, *cards)))
    assert len(skills) == len(kernel.P13_PLAYBOOKS) + len(TYPE_CARDS)
    assert lint_catalog([(skill.name, skill.description) for skill in skills]) == []


def test_a_designer_tool_name_in_a_card_is_caught():
    """The wording check itself: a designer's tool or file is refused, platform parts pass."""
    assert OWN_NAME.findall("The agent reads it with load_agent and writes access.yaml.") == ["load_agent", "access.yaml"]
    assert not OWN_NAME.findall("Built from documents, a database connection, the shop connector and schedules.")
