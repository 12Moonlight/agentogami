"""The shelf (`clients/brain/skills/shelf/`): skills contributors add that no brain loads until a maintainer promotes one.

Every shelf skill passes the same checks `agentogami skill check` runs, with the brain's own tool names, and merging one
changes no brain: no profile pins a shelf skill, and no shelf name is taken by a built-in playbook."""

from brain import kernel

from agentogami.hosts.skill_check import check_skill_folder

SKILLS = kernel.BRAIN_CLIENT / "skills"
SHELF = SKILLS / "shelf"
PROFILES = (kernel.BRAIN_PLAYBOOKS, kernel.P12_PLAYBOOKS, kernel.P13_PLAYBOOKS, kernel.P13L_PLAYBOOKS, kernel.P14_PLAYBOOKS)


def shelf_folders():
    return sorted(path.parent for path in SHELF.glob("*/SKILL.md"))


def built_in_names():
    return {path.parent.name for path in SKILLS.rglob("SKILL.md") if SHELF not in path.parents}


def test_the_shelf_exists_and_says_what_it_is():
    assert (SHELF / "README.md").is_file()


def test_every_shelf_skill_passes_the_check():
    tools = frozenset(kernel.prompt_tool_names())
    for folder in shelf_folders():
        report = check_skill_folder(folder, known_tools=tools, taken_names=frozenset(built_in_names()))
        assert report.ok, (folder.name, [finding.as_dict() for finding in report.findings])


def test_no_brain_loads_a_shelf_skill():
    pinned = {str(entry) for profile in PROFILES for entry in profile}
    assert not [name for name in pinned if "shelf" in name.split("/")]
    assert not {folder.name for folder in shelf_folders()} & built_in_names()
