"""A skill's front matter is read the way the open Agent Skills format says: YAML first, the plain `key: value` reader when
the YAML is not valid (a description with an unquoted colon), and never a description that is silently cut."""

import pathlib

import pytest

from agentogami.capabilities.skills.lint import lint_skill
from agentogami.capabilities.skills.loader import discover_skills, front_matter

BRAIN_SKILLS = pathlib.Path(__file__).resolve().parents[2] / "clients" / "brain" / "skills"
FULL = "Use when the client asks for the weekly sales summary and wants it as a table with totals per region."


def read(front: str, body: str = "Steps.\n"):
    [skill] = discover_skills(((f"---\n{front}---\n{body}".encode(), True),))
    return skill


def line_reader(front: str) -> dict[str, str]:
    """The reader this module replaced, kept here as the reference for skills that were read correctly before."""
    meta = {}
    for line in front.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or ":" not in line:
            continue
        key, _, value = line.partition(":")
        meta[key.strip().lower().replace("-", "_")] = value.strip().strip("'\"")
    return meta


@pytest.mark.parametrize("front", [
    f"name: weekly-sales\ndescription: {FULL}\n",
    "name: weekly-sales\ndescription: Use when the client asks for the weekly sales summary\n"
    "  and wants it as a table with totals per region.\n",
    "name: weekly-sales\ndescription: >-\n  Use when the client asks for the weekly sales summary\n"
    "  and wants it as a table with totals per region.\n",
    "name: weekly-sales\ndescription: |\n  Use when the client asks for the weekly sales summary\n"
    "  and wants it as a table with totals per region.\n",
    f'name: "weekly-sales"\ndescription: "{FULL}"\n',
    f"name: weekly-sales\ndescription: '{FULL}'\n",
], ids=["one line", "wrapped", "folded block", "literal block", "double quoted", "single quoted"])
def test_a_description_is_read_in_full_however_it_is_laid_out(front):
    skill = read(front)
    assert (skill.name, skill.description) == ("weekly-sales", FULL)


def test_an_unquoted_colon_still_reads_the_whole_line():
    # Not valid YAML, and common in hand-written skills: the plain reader takes over, as before.
    skill = read("name: refunds\ndescription: Use when: the client asks about a refund, a return or a credit note.\n")
    assert skill.description == "Use when: the client asks about a refund, a return or a credit note."


def test_a_wrapped_description_with_a_colon_is_read_in_full():
    skill = read("name: refunds\ndescription: Use when: the client asks about a refund,\n  a return or a credit note.\n")
    assert skill.description == "Use when: the client asks about a refund, a return or a credit note."


@pytest.mark.parametrize("front", [
    "name: tickets\ndescription: Use for ticket #12 style ids and nothing else.\n",
    "name: tickets\ndescription: Use for ticket ids\n  like #12 and nothing else.\n",
], ids=["one line", "wrapped"])
def test_a_description_that_yaml_would_cut_at_a_comment_is_refused_not_shortened(front):
    with pytest.raises(ValueError, match="quotes"):
        read(front)
    assert read('name: tickets\ndescription: "Use for ticket #12 style ids and nothing else."\n').description == \
        "Use for ticket #12 style ids and nothing else."
    assert read("name: csharp\ndescription: Use for C# code and F# code.\n").description == "Use for C# code and F# code."


def test_the_optional_fields_of_the_open_format_are_read_and_grant_nothing():
    skill = read("name: pdf-forms\ndescription: Use when a PDF form has to be filled in.\nlicense: Apache-2.0\n"
                 "compatibility: needs python 3.12\nmetadata:\n  name: not-the-skill-name\n  author: someone\n"
                 "  version: \"1.0\"\n")
    assert (skill.name, skill.description, skill.tools) == ("pdf-forms", "Use when a PDF form has to be filled in.", ())


@pytest.mark.parametrize("front", [
    "name: one\nname: two\ndescription: Use when testing.\n",
    "name: one\ndescription: Use when testing.\nDescription: Use when testing again.\n",
    "name:\n  - one\ndescription: Use when testing.\n",
    "name: one\ndescription:\n  when: testing\n",
    "name: one\n",
    "description: Use when testing.\n",
], ids=["duplicate name", "duplicate in another case", "name is a list", "description is a map", "no description", "no name"])
def test_bad_metadata_is_still_refused(front):
    with pytest.raises(ValueError, match="metadata"):
        read(front)


def test_values_stay_text():
    skill = read("name: 123\ndescription: true\n")
    assert (skill.name, skill.description) == ("123", "true")


def test_the_held_tools_and_family_read_as_before():
    skill = read("name: lookups\ndescription: Use when an order has to be found.\nfamily: lookups\n"
                 "tools: lookup_order, find_order\n")
    assert (skill.family, skill.tools) == ("lookups", ("lookup_order", "find_order"))


def test_every_built_in_skill_reads_exactly_as_it_did():
    paths = sorted(BRAIN_SKILLS.rglob("SKILL.md"))
    assert len(paths) >= 34
    for path in paths:
        text = path.read_text(encoding="utf-8-sig")
        front = text.split("---\n", 2)[1]
        before, now = line_reader(front), front_matter(front)
        for key in ("name", "description", "family", "tools"):
            assert now.get(key, "") == before.get(key, ""), (path, key)


def test_the_check_sees_the_whole_description_of_a_wrapped_skill():
    text = ("---\nname: weekly-sales\ndescription: Use when the client asks for the weekly sales summary\n"
            "  and wants it as a table with totals per region.\n---\nSteps.\n")
    assert lint_skill("weekly-sales", {"SKILL.md": text}, known_tools=frozenset()).description == FULL
