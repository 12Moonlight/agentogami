"""The designer's per-turn text as typed sections (`kernel/context/volatile.Section`).

The host renders the designer's always-on blocks as one text (`hosts/brain.py`, after `brain.tail_budget.fit_tail`). The request
tail states a section again only when it changed, and on a tool step only the sections marked for it, so the blocks are cut
into named sections here, by the brain's own parser (`brain.tail_budget.split_blocks`): it finds every untrusted block first
and a hash-tagged block only outside them, so a heading written inside the client's material (a knowledge map in markdown,
) never starts a section and is never stated outside its wrapper and its data note. A section's name is the block's own
tag or source name (`client-needs`, `design-phases`, `workspace_knowledge_map`, ...), or, for a plain-text block such as
`## Connections`, its heading's letters (no digits, so a count in a heading never makes a new section). Text with no heading
after a data or tagged block is a section of its own, named by the letters of its first line up to a colon (the lessons review
nudge after the knowledge map), so the block is not stated again when that text comes or goes.

Stated again on a tool step (`STEP`), because the prompt tells the designer to answer from them and to trust them over its
memory, and they change on machine events inside a turn:

- `self-test-progress`, a running self-test's progress at p13 (`hosts/brain.progress_section`), so a tick restates it alone;
- `design-phases`, the status line: a self-test's progress and result and its gates (prompt: "The status line is the
  platform's truth about where the work stands"; "When the status line says the Go live gate is met, report the result");
- `next-move`, the Next move (removed by the id stays so an older conversation's section closes as before);
- `project-facts`, the platform facts of the project record ("Trust it over your memory");
- `workspace_knowledge_map`, the knowledge map: (2), the request after an ingest shows the map;
- `resume-stamp`, the Resume block's record stamp, which moves with every write of the designer and which its first change
  after a reset must name (WS-C rule 10). It is taken out of the Resume block for that: the rest of the block is orientation
  for the turn, so it is not stated again on every step.

Stated once a turn (they change by the designer's own calls, whose results say what changed, or by the client between turns):
the needs (`record_needs` returns the statement), the working records (decisions, records, the briefing), the project notes
(`update_project`), the pointer line's counts (`## Project files`), the workbench line (its runs answer as tool results), the
connections (the client connects outside the turn), the workspace home counts, Home's Go live fact, the lessons, the research rule and the Resume
block itself.
"""
from __future__ import annotations

import re

from brain.tail_budget import Block, split_blocks

from agentogami.kernel.context.volatile import Section

STEP = frozenset({"design-phases", "self-test-progress", "next-move", "project-facts", "workspace_knowledge_map", "resume-stamp"})
"""The sections stated again on a tool step (see the module docstring)."""

_STAMP = "Record stamp: "
_REPLACES = "(This replaces the earlier statement of this section.)"   # `kernel/context/tail.REPLACES`, as read back
_HEADING = re.compile(r'\n\n(?=## |Record stamp: |\(The earlier note that began ")')


def _name(heading: str) -> str:
    """A plain-text section's name from its heading: its letters, lower case (no digits: a count is not a new section)."""
    return "text:" + (re.sub(r"[^a-z]+", "-", heading.lower()).strip("-") or "untitled")


def brain_sections(text: str | None) -> list[Section]:
    """`text` (the host's per-turn blocks, joined) as its sections, in order (see the module docstring). Joining the sections'
    texts with a blank line between them gives `text` back, but for the Resume block's record stamp, which follows the block
    as a section of its own."""
    if not text:
        return []
    named: list[list[str]] = []   # [name, text]

    def plain(piece: str) -> None:
        for chunk in _HEADING.split(piece):
            if not chunk.strip():
                continue
            first = chunk.lstrip("\n").split("\n", 1)[0]
            if first == _REPLACES:   # a statement read back that replaces an earlier one (`context/tail.REPLACES`): its own line
                first = (chunk.lstrip("\n").split("\n", 2)[1:2] or [""])[0]
            if first.startswith(_STAMP):            # the Resume block's record stamp, when the text is read back
                named.append(["resume-stamp", chunk.strip("\n")])
            elif first.startswith('(The earlier note that began "'):   # a closing line of a section with no heading
                named.append(["text:closed", chunk.strip("\n")])
            elif first.startswith("## "):
                named.append([_name(first[3:]), chunk.strip("\n")])
            elif named and named[-1][0].startswith("text:"):
                named[-1][1] += chunk if chunk.startswith("\n") else "\n\n" + chunk.strip("\n")
            elif named:   # text with no heading after a data or tagged block (the lessons nudge after the map): its own
                named.append([_name(first.split(":", 1)[0]), chunk.strip("\n")])
            else:
                named.append(["text:", chunk.strip("\n")])

    for block in split_blocks(text):
        if block.kind == "text":
            plain(block.head)
        elif block.kind == "untrusted":
            rendered = block.render()
            if named and named[-1][0].startswith("text:"):
                named[-1][0] = block.name           # the heading and data note before it belong to it
                named[-1][1] += ("\n" if not named[-1][1].endswith("\n") else "") + rendered
            else:
                named.append([block.name, rendered])
        elif block.name == "resume":
            stamp = next((line for line in block.lines or () if line.startswith(_STAMP)), None)
            if stamp is not None:
                kept = Block(block.kind, block.name, head=block.head, lines=[line for line in block.lines if line != stamp],
                             tail=block.tail, cuts=block.cuts, paths=block.paths, reader=block.reader)
                named.append(["resume", kept.render()])
                named.append(["resume-stamp", stamp])
            else:
                named.append(["resume", block.render()])
        else:
            named.append([block.name, block.render().strip("\n")])
    return [Section(name, body.strip("\n"), name in STEP) for name, body in named if body.strip()]
