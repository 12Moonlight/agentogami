"""`agentogami skill check <folder>`: every offline check of one skill folder, before a pull request or an upload.

A skill is a folder in the open Agent Skills format (agentskills.io): `SKILL.md` with `name` and `description` in its
front matter, then the instructions, plus optional text files under `references/`, `templates/`, `assets/` and `scripts/`.
This runs, on the files as they are on disk, the checks the engine applies when a skill is added: the format's own rules
for the name, the scanner (`capabilities/skills/proposal.py:scan_skill`) and the content checks
(`capabilities/skills/lint.py:lint_skill`). It reads files and prints; it writes nothing, loads nothing and calls no model.

`evals/` holds the skill's test cases. They travel with the skill and are never part of it: they are not scanned into
the pin, so a changed test never changes what an agent loads.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

from agentogami.capabilities.skills.lint import LintFinding, SkillLint, lint_skill
from agentogami.capabilities.skills.proposal import MAX_BYTES, MAX_FILES

__all__ = ["SkillFolderError", "SkillReport", "check_skill_folder", "render_report"]

# The name rule of the open format: lowercase letters, digits and single hyphens, as the folder is named.
STANDARD_NAME = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
TEST_CASES_DIR = "evals"


class SkillFolderError(Exception):
    """The path is not a skill folder the command can read (no folder, no SKILL.md)."""


@dataclass(frozen=True)
class SkillReport:
    """What `check_skill_folder` found: the checks' verdict and how many test cases the folder carries."""

    lint: SkillLint
    test_cases: int = 0
    tools_checked: bool = False
    extra: tuple[LintFinding, ...] = field(default=())

    @property
    def findings(self) -> tuple[LintFinding, ...]:
        return (*self.extra, *self.lint.findings)

    @property
    def ok(self) -> bool:
        return not self.findings

    def as_dict(self) -> dict:
        return {"name": self.lint.name, "ok": self.ok, "description": self.lint.description, "pin": self.lint.pin,
                "body_words": self.lint.body_words, "test_cases": self.test_cases, "tools_checked": self.tools_checked,
                "findings": [finding.as_dict() for finding in self.findings], "cautions": list(self.lint.cautions)}


def check_skill_folder(folder: Path, *, known_tools: frozenset[str] | None = None,
                       taken_names: frozenset[str] = frozenset()) -> SkillReport:
    """Every offline check of the skill in `folder`. `known_tools` are the tool names the skill may name (None: tool
    names are not checked, because the command cannot know which agent the skill is for); `taken_names` the names it may
    not use."""
    folder = Path(folder)
    if not folder.is_dir() or not (folder / "SKILL.md").is_file():
        raise SkillFolderError(f"{folder} is not a skill folder: it needs a SKILL.md")
    name = folder.resolve().name
    files: dict[str, str] = {}
    extra: list[LintFinding] = []
    cases: set[str] = set()
    size = 0
    for path in sorted(folder.rglob("*")):
        relative = path.relative_to(folder).as_posix()
        parts = relative.split("/")
        if parts[0] == TEST_CASES_DIR:
            if len(parts) > 2 and path.is_file():
                cases.add(parts[1])
            continue
        if path.is_symlink():
            extra.append(LintFinding(relative, 0, "structure", "a skill holds plain files, never a link"))
            continue
        if not path.is_file():
            continue
        size += path.stat().st_size
        if len(files) >= MAX_FILES or size > MAX_BYTES:
            extra.append(LintFinding(relative, 0, "structure", f"a skill holds at most {MAX_FILES} files and "
                                     f"{MAX_BYTES} bytes"))
            break
        try:
            files[relative] = path.read_bytes().decode("utf-8")
        except UnicodeDecodeError:
            extra.append(LintFinding(relative, 0, "structure", "the file is not UTF-8 text: a skill holds text files only"))
    if STANDARD_NAME.fullmatch(name) is None or len(name) > 64:
        extra.append(LintFinding("SKILL.md", 0, "name", "the folder and the name are at most 64 lowercase letters, digits "
                                 "and single hyphens (the open format's rule), for example weekly-sales"))
    try:
        lint = lint_skill(name, files, known_tools=known_tools or frozenset(), taken_names=taken_names)
    except ValueError as invalid:   # the front matter itself: fixed sentences of the loader, never file content
        lint = SkillLint(name=name, description="", pin=None, body_words=0,
                         findings=(LintFinding("SKILL.md", 1, "structure", str(invalid)),))
    if known_tools is None:
        lint = SkillLint(name=lint.name, description=lint.description, pin=lint.pin, body_words=lint.body_words,
                         findings=tuple(found for found in lint.findings if found.rule != "unknown_tool"),
                         cautions=lint.cautions)
    return SkillReport(lint=lint, test_cases=len(cases), tools_checked=known_tools is not None, extra=tuple(extra))


def render_report(report: SkillReport) -> str:
    """The report as the lines the command prints: one `file:line: rule: sentence` per finding."""
    lint = report.lint
    lines = [f"{lint.name}: {'ok' if report.ok else f'{len(report.findings)} to fix'}"]
    if lint.description:
        lines.append(f"  description: {lint.description}")
    if lint.pin:
        lines.append(f"  pin: {lint.pin}  body: {lint.body_words} words  test cases: {report.test_cases}")
    lines.extend(f"  {found.path}:{found.line}: {found.rule}: {found.message}" for found in report.findings)
    lines.extend(f"  caution: {item['path']} line {item['line']}: {item['what']}" for item in lint.cautions)
    if not report.tools_checked:
        lines.append("  tool names were not checked: pass --tools with the names of the agent's tools to check them")
    return "\n".join(lines)
