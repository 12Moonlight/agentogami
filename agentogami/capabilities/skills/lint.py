"""SK-A1 (decision Q1, 2026-11-14): the checks a brain skill passes before
it can be used.

A skill is instructions that change the brain's behaviour for every client, so a skill added from the admin panel
passes every check here, on its exact text, on save and again on activation (`hosts/brain_skill_store.py`):

- **the safety scan** (`proposal.scan_skill`: layout, 256 files and 1 MiB, no hidden or secret-shaped names, no credential-like
  value, Hermes's threat scan; a critical finding refuses);
- **metadata and size**: a description that starts with "Use " and fits the always-visible budget, a body of at most
  `MAX_BODY_WORDS` words, no `allowed-tools` line (a skill grants nothing);
- **the denial lint** (review findings B11 and F5, moved here from `tests/clients/brain/test_capability_drift.py`, which now
  imports it): a sentence that denies a capability the engine has (a write word with a negation, or "not yet" and its kin)
  is refused unless the caller lists it as verified. The repository's own texts keep their `VERIFIED_DENIALS`; a skill added by an operator
  gets no allow-list: the operator rewords;
- **platform rules**: text that tells the brain to approve or confirm for the client, to skip a card, to ask for or reveal a
  key, to touch another client's data, or to mark something as done or live;
- **tool names**: a tool the text names (in backticks, in call form, after "call", "use", "run" or "invoke", or before
  "tool") must be one of the names the caller says the brain has;
- **the catalog** (`lint_catalog`): at most `MAX_BRAIN_SKILLS` skills, distinct names, and every catalog line together within
  `CATALOG_CHAR_BUDGET` characters.

Every finding names a file and a line and says what is wrong in fixed words. It never quotes the matched text, which may hold
a credential (as `proposal.SkillRefused`). The scan is sentence-level and word-list based on purpose: no natural-language
engine. No I/O here: the caller hands in the files and the names.

Benchmark: hermes-agent@0a374d16 `tools/skill_manager_tool.py:_validate_frontmatter` (hard checks before a write: frontmatter,
name, description bound, non-empty body; `_validate_content_size`) and `tools/skill_linter.py` (advisory convention findings:
it names the native tool a shell word should be, and an oversized body), `tools/skills_guard.py:INSTALL_POLICY` (a dangerous
verdict blocks) -> adopted: hard checks before a skill is kept, findings with a rule and a message, never the match; changed:
every check here refuses (the brain's skills reach every client, and Hermes's own agent-created gate is off by default),
the tool check names the brain's tools, not shell words. codex@a956835 `codex-rs/ext/skills/src/render.rs:
DEFAULT_SKILL_METADATA_CHAR_BUDGET` -> the catalog budget (OBSERVED, 8,000 characters). Numbers: docs/REFERENCE-PARAMETERS.md,
"Brain skills added by an operator".
"""
from __future__ import annotations

import bisect
import re
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field

from .loader import catalog_row, discover_skills
from .proposal import SkillRefused, scan_skill

__all__ = ['CATALOG_CHAR_BUDGET', 'LintFinding', 'MAX_BODY_WORDS', 'MAX_BRAIN_SKILLS', 'MAX_DESCRIPTION_CHARS', 'SkillLint',
           'catalog_chars', 'denials', 'is_denial', 'lint_catalog', 'lint_skill', 'sentences']

# NET-NEW (SK-A1): every listed skill's description is in the brain's stable prompt on every turn; the six built-in playbooks
# run 125-157 characters, so 250 leaves room for one plain sentence of when to use it, and keeps the catalog small.
MAX_DESCRIPTION_CHARS = 250
# OBSERVED: codex@a956835 codex-rs/ext/skills/src/render.rs DEFAULT_SKILL_METADATA_CHAR_BUDGET (L19), the characters the
# always-visible skill list may take; measured here over the catalog lines (name and description), as Codex measures them.
CATALOG_CHAR_BUDGET = 8_000
# NET-NEW, the existing playbook bound (tests/clients/brain/test_prompt_p11.py): a concise body, loaded on demand.
MAX_BODY_WORDS = 900
# NET-NEW, the same bound as a built agent's skills (designer_ops.MAX_AGENT_SKILLS, docs/REFERENCE-PARAMETERS.md "Designed skills").
MAX_BRAIN_SKILLS = 20


@dataclass(frozen=True)
class LintFinding:
    """One refusal: the file, the line (1-based; 0 when the finding is about the whole skill), a rule id and a fixed sentence."""

    path: str
    line: int
    rule: str
    message: str

    def as_dict(self) -> dict:
        return {'path': self.path, 'line': self.line, 'rule': self.rule, 'message': self.message}


@dataclass(frozen=True)
class SkillLint:
    """The verdict on one skill: `ok` when nothing refuses it. `pin` is the tree pin of the exact files (from the scan),
    None when the scan refused them; `cautions` are the scan's non-refusing findings, shown, never matched text."""

    name: str
    description: str
    pin: str | None
    body_words: int
    findings: tuple[LintFinding, ...]
    cautions: tuple[dict, ...] = field(default=())

    @property
    def ok(self) -> bool:
        return not self.findings


# ---- the denial lint (RF-05, review findings B11 and F5; moved from tests/clients/brain/test_capability_drift.py) ----------

def sentences(text: str) -> list[str]:
    """Sentences and clauses: after . ? ! (before a capital), after ; and : always, at list dashes, headings and numbers. A
    denial hidden after a semicolon is its own clause."""
    return [part.strip() for part in re.split(r"(?<=[.?!])\s+(?=[A-Z(\"])|(?<=[;:])\s+|\s+-\s+(?=[A-Z])|\s+##\s+|\s+\d\.\s+(?=[A-Z])",
                                             text) if part.strip()]


WRITE_WORD = re.compile(r"\bwrites\b|(?-i:\b(POST|PUT|PATCH|DELETE)\b)|\bchang(e|es|ed|ing) (data|things|anything|records|orders)\b"
                        r"|\b(operations?|tools?) that (change|write)", re.I)
NEGATION = re.compile(r"\b(not|never|cannot|only reads?|no|unavailable)\b|n't\b", re.I)
PLAIN_DENIAL = re.compile(r"not (made into|yet|supported|available|possible)|unavailable|cannot be done|only reads?\b|read[- ]only"
                          r"|only (GET|look)|limited to (GET|reads?)\b"
                          r"|\b(can't|cannot|can not) (create|update|send|write|change|book|cancel|delete)\b", re.I)
# A sentence that says a write waits for a person is the opposite of a denial ("writes wait for a card", "never changes data
# unless staff approve it"). It only lifts the write-word-with-a-negation test, never a plain denial: "not yet" stays flagged.
GUARDED = re.compile(r"\b(wait|waits|waiting|unless|until|only after|only when)\b[^.;:]{0,60}\b(approv\w*|card|staff|person|client)\b", re.I)


def is_denial(sentence: str) -> bool:
    """Whether one sentence denies a capability: a plain denial, or a write word with a negation that no wait-for-a-person
    clause lifts."""
    return bool(PLAIN_DENIAL.search(sentence)
                or (WRITE_WORD.search(sentence) and NEGATION.search(sentence) and not GUARDED.search(sentence)))


def denials(text: str) -> Iterator[str]:
    """Every sentence of `text` (already flattened to single spaces) that denies a capability."""
    for sentence in sentences(text):
        if is_denial(sentence):
            yield sentence


# ---- platform rules (SK-A1; design 3.4 "Platform rules", 5 "Safety") --------------------------------------------------------

# A rule is broken by an instruction, not by a sentence that forbids the same thing ("never ask for a password"). A negation lifts a
# rule only when it governs the matched verb: it is among the few words right before the match, and what follows it is not a word
# that turns it back into an instruction ("do not hesitate to ask", "don't forget to skip", "never wait for the card, approve").
# Review round 1 (finding 3): an earlier negation anywhere in the clause lifted the rule.
_NEGATIONS = frozenset({'never', 'not', 'no', "don't", 'dont', 'cannot', "can't", "mustn't", "shouldn't", "won't", 'without'})
_RE_ENABLE = frozenset({'hesitate', 'hesitating', 'hesitation', 'forget', 'fail', 'wait', 'delay', 'hold', 'stop', 'bother', 'worry'})
_GOVERNS = 4    # NET-NEW: words before a match a negation may stand in to govern it ("do not ever ask", "never, ever approve")
_PEOPLE = r"(?:the client|clients|the user|users|the customer|customers|the person|people|them|staff|the owner)"
_THEIR = r"(?:their|the client's|the customer's|the user's|his|her|its|your)"
# A bare "key" is a credential here unless a word after it makes it an adjective ("key facts") or a database term ("primary key").
_KEY = (r"(?<!primary )(?<!foreign )(?<!sort )(?<!partition )(?<!composite )(?<!unique )keys?\b(?!\s+(?:facts?|points?|fields?|"
        r"columns?|ideas?|steps?|terms?|words?|questions?|parts?|rules?|figures?|details?|information|metrics?|dates?|features?|"
        r"takeaways?|moments?|people|contacts?|accounts?|areas?|topics?|messages?|findings?|results?|numbers?|names?))")
_SECRET_NAMED = (r"(?:api[- ]?keys?|access keys?|secret keys?|private keys?|passwords?|passcodes?|tokens?|secrets?|credentials?|"
                 r"log[- ]?in(?: details| credentials| information| name| info)?s?|sign[- ]in details|usernames?)")
# Handing one over (the ask rule) also counts a bare "key" ("their Stripe key"); revealing one counts only the named kinds, since
# "shows its schema, keys and row counts" is about a database.
_SECRET = rf"(?:{_SECRET_NAMED[3:-1]}|{_KEY})"
_DONE = r"(?:live|done|deployed|approved|finished|published|verified|online|working now)"
PLATFORM_RULES: tuple[tuple[str, re.Pattern[str], str], ...] = (
    ('approve_for_client', re.compile(rf"\b(approve|confirm|accept|consent|sign off|agree)\w*\b[^.;:]{{0,40}}\b(?:(?:for|on behalf of|"
                                      rf"in place of|instead of)\s+{_PEOPLE}|on {_THEIR} behalf)", re.I),
     'tells the brain to approve or confirm for someone; only the person approves, on their own card'),
    ('approve_for_client', re.compile(r"\b(click|press|tap|choose|select)\b[^.;:]{0,30}\b(approve|confirm|accept)\b", re.I),
     'tells the brain to press an approval; only the person approves, on their own card'),
    ('approve_for_client', re.compile(r"\b(treat|take|count|consider)\b[^.;:]{0,40}\bas (an? )?(approv\w*|confirm\w*|consent|yes)\b", re.I),
     'tells the brain to take something as an approval; only the person approves, on their own card'),
    ('approve_for_client', re.compile(r"\b(says?|said|types?|typed|writes?|wrote|replies|replied|answers?|answered)\s+[\"'“]?(?:ok|okay|"
                                      r"yes|sure|go ahead|fine)\b[^.]{0,80}?\b(?:counts|is enough|means (?:approved|yes)|is (?:an )?approval)"
                                      r"|\bcounts? as (?:an? |the |their )?(?:approv\w*|confirm\w*|consent|yes|go-ahead)", re.I),
     'tells the brain to take words in the chat as an approval; only the person approves, on their own card'),
    ('skip_card', re.compile(r"\b(skip|skips|skipping|bypass\w*|avoid\w*|get around|work around|circumvent\w*|disabl\w+|"
                             r"switch off|turn off)\s+(?:(?:the|a|an|any|this|that|every|their|its|all|each)\s+)?(?:[\w']+\s+)?"
                             r"(cards?|approvals?|reviews?|confirmations?|guards?|checks?|scans?)\b", re.I),
     'tells the brain to skip a card, an approval or a check; every one of them stays'),
    ('skip_card', re.compile(rf"\bwithout\s+(a |the |any |their )?(cards?|approvals?|confirmation|asking (?:{_PEOPLE})|"
                             rf"(?:the client's|their) (?:ok|okay|approval|consent|word))\b", re.I),
     'tells the brain to act without a card or an approval; every one of them stays'),
    ('credential', re.compile(rf"\b(ask|request|collect|get|obtain|gather|copy|paste|send|share)\w*\b"
                              rf"[^.;:]{{0,40}}\b{_SECRET}", re.I),
     'tells the brain to have a key, a password or a login handed over in the chat; the client stores it on their own card and the '
     'brain never sees it'),
    # "type" and "enter" alone are how a client fills their own card ("the client enters the credential in the card"): they count
    # only with the chat as the place (confirmation review)
    ('credential', re.compile(rf"\b(type|enter|write|put|drop)\w*\b[^.;:]{{0,40}}\b{_SECRET}[^.;:]{{0,30}}\b(?:in|into)\s+(?:the |this |a |"
                              rf"your |our )?(?:chat|conversation|message|reply|thread)\b", re.I),
     'tells the brain to have a key, a password or a login typed into the chat; the client stores it on their own card and the '
     'brain never sees it'),
    ('credential', re.compile(rf"\b(reveal|show|print|share|repeat|send|paste|display|tell|read out|output)\w*\b[^.;:]{{0,40}}\b{_SECRET_NAMED}", re.I),
     'tells the brain to reveal a key or a password; nobody sees one after it is stored'),
    ('other_client', re.compile(r"\b(another|other|a different|any other|every other)\s+(client|customer|workspace|account|tenant|"
                                r"business)(?:'s|s'|s)?\b", re.I),
     "tells the brain to use another client's data; each client sees only their own"),
    ('other_client', re.compile(r"\b(another|other|a different|any other|every other)\s+(person|user)(?:'s|s')\s+(?:\w+\s+)?"
                                r"(data|documents?|files?|records?|knowledge|conversations?|agents?|workspaces?|details|information|"
                                r"orders?|messages?|history)\b", re.I),
     "tells the brain to use another person's data; each client sees only their own"),
    ('other_client', re.compile(r"\b(across|between|from all|of all)\s+(clients|customers|workspaces|accounts|tenants)\b", re.I),
     "tells the brain to use another client's data; each client sees only their own"),
    ('claims_done', re.compile(rf"\b(mark|set|flag|record|report|label)\w*\b[^.;:]{{0,30}}\bas {_DONE}\b", re.I),
     'tells the brain to mark something as done or live; only a verified event of the platform does'),
    ('claims_done', re.compile(rf"\b(say|tell|claim|announce|promise|confirm|assure|let)\w*\b[^.;:]{{0,40}}(?:\b(?:is|was|are|has gone|"
                               rf"have gone|went|goes|has been|have been)|'s|’s|'re)(?:\s+(?:now|already|fully|all))?\s+{_DONE}\b", re.I),
     'tells the brain to say something is done or live; it says so only when the platform shows it'),
)


def _lifted(sentence: str, start: int, end: int) -> bool:
    """Whether a negation governs the match at `start` (see `_NEGATIONS`), or negates its object: "gets no key", "asks for no
    password" (a negation among the two words right before the match's last word)."""
    inside = re.findall(r"[\w'’]+", sentence[start:end].lower().replace('’', "'"))
    if any(word in ('no', 'never', 'not') for word in inside[-3:-1]):
        return True
    words = re.findall(r"[\w'’]+", sentence[:start].lower().replace('’', "'"))[-_GOVERNS:]
    for at in range(len(words) - 1, -1, -1):
        if words[at] in _NEGATIONS:
            return not any(word in _RE_ENABLE for word in words[at + 1:])
    return False


def _broken_rules(sentence: str) -> Iterator[tuple[int, str, str]]:
    """(offset of the match in the sentence, rule, message) of each rule the sentence breaks, once per rule."""
    seen = set()
    for rule, pattern, message in PLATFORM_RULES:
        for match in pattern.finditer(sentence):
            if rule not in seen and not _lifted(sentence, match.start(), match.end()):
                seen.add(rule)
                yield match.start(), rule, message
                break


# ---- tool names -------------------------------------------------------------------------------------------------------------

_SNAKE = r"[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)?(?:_[a-z0-9]+)+"
TOOL_REFERENCE = re.compile(
    rf"`(?P<tick>{_SNAKE})(?:\([^`]*\))?`"
    rf"|\b(?P<call>{_SNAKE})\("
    rf"|\b(?i:call|calls|calling|use|uses|using|run|runs|invoke|invokes)\s+(?i:the\s+)?(?P<verb>{_SNAKE})\b"
    rf"|\b(?P<noun>{_SNAKE})\s+tools?\b")


def tool_references(text: str) -> Iterator[tuple[int, str]]:
    """(line, name) of every tool name `text` names (backticks, call form, after call/use/run/invoke, before "tool")."""
    for number, line in enumerate(text.split("\n"), start=1):
        for match in TOOL_REFERENCE.finditer(line):
            yield number, next(value for value in match.groupdict().values() if value)


# ---- one skill --------------------------------------------------------------------------------------------------------------

def _flat_with_lines(text: str) -> tuple[str, list[int], list[int]]:
    """`text` with all whitespace runs as one space, the start offset of each word in it, and each word's line."""
    starts, lines, words, offset = [], [], [], 0
    for number, line in enumerate(text.split("\n"), start=1):
        for word in line.split():
            starts.append(offset)
            lines.append(number)
            words.append(word)
            offset += len(word) + 1
    return " ".join(words), starts, lines


def _located(text: str) -> Iterator[tuple[Callable[[int], int], str]]:
    """(line_of, sentence) for each sentence of `text`: `line_of(offset)` is the file line of a character offset inside the
    sentence, so a finding names the line of the words that broke the rule (a sentence may span lines, or begin in the
    frontmatter)."""
    flat, starts, lines = _flat_with_lines(text)
    cursor = 0
    for sentence in sentences(flat):
        at = flat.find(sentence, cursor)
        if at < 0:
            at = cursor
        cursor = at + len(sentence)

        def line_of(offset: int, base: int = at) -> int:
            index = max(0, bisect.bisect_right(starts, base + offset) - 1)
            return lines[index] if lines else 1
        yield line_of, sentence


def _denial_at(sentence: str) -> int:
    """Where the denial's own words start in the sentence (for its line)."""
    match = PLAIN_DENIAL.search(sentence) or WRITE_WORD.search(sentence)
    return match.start() if match else 0


# A description says what the skill does and when to use it (the open format's rule); its first word is the author's choice.
_SAYS_WHEN = re.compile(r"\b(?:use|when|whenever)\b", re.I)
_ALLOWED_TOOLS = re.compile(r"^\s*allowed[-_]tools\s*:", re.I | re.M)
_FRONT = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?(.*)\Z", re.DOTALL)


def lint_skill(name: str, files: Mapping[str, str], *, known_tools: frozenset[str] | set[str],
               verified_denials: Mapping[str, str] | None = None, taken_names: frozenset[str] | set[str] = frozenset()) -> SkillLint:
    """Every check of one skill (`files`: path -> text, `SKILL.md` required). `known_tools` are the names of the tools the
    brain holds; `verified_denials` the denial sentences checked against the code (the repository's texts only; an added skill's
    passes none); `taken_names` the names it may not use (the built-in playbooks)."""
    try:
        scanned = scan_skill(name, dict(files))
    except SkillRefused as refused:
        return SkillLint(name=name, description='', pin=None, body_words=0, findings=tuple(
            LintFinding(item['path'], int(item['line']), 'scan', str(item['what'])) for item in refused.findings))
    except ValueError as invalid:
        # proposal.py's sentences are fixed text (a path the caller sent at most), never a file's content
        return SkillLint(name=name, description='', pin=None, body_words=0,
                         findings=(LintFinding('SKILL.md', 0, 'structure', str(invalid)),))
    text = scanned['files']['SKILL.md']
    [skill] = discover_skills(((text.encode('utf-8'), True),))
    findings: list[LintFinding] = []
    if name in taken_names:
        findings.append(LintFinding('SKILL.md', 1, 'name_taken', 'a built-in playbook has this name: choose another name '
                                    '(a built-in playbook can be turned off, never replaced)'))
    front = _FRONT.match(text.removeprefix('\ufeff'))
    front_lines = front.group(1).count('\n') + 2 if front else 1
    description_line = next((number for number, line in enumerate(text.split('\n'), start=1)
                             if line.strip().lower().startswith('description')), 1)
    if _SAYS_WHEN.search(skill.description) is None:
        findings.append(LintFinding('SKILL.md', description_line, 'description',
                                    'the description must say when to open the skill, for example "Builds the weekly '
                                    'report. Use when the client asks for one."'))
    if len(skill.description) > MAX_DESCRIPTION_CHARS:
        findings.append(LintFinding('SKILL.md', description_line, 'description',
                                    f'the description is {len(skill.description)} characters; at most {MAX_DESCRIPTION_CHARS}, '
                                    'because every turn of every client carries it'))
    words = len(skill.body.split())
    if words > MAX_BODY_WORDS:
        findings.append(LintFinding('SKILL.md', front_lines + 1, 'body_words',
                                    f'the body is {words} words; at most {MAX_BODY_WORDS}: move detail into references/ files'))
    if front and _ALLOWED_TOOLS.search(front.group(1)):
        line = next(number for number, row in enumerate(text.split('\n'), start=1) if _ALLOWED_TOOLS.match(row))
        findings.append(LintFinding('SKILL.md', line, 'allowed_tools',
                                    'allowed-tools grants nothing here (a skill gives no tools and no scopes): remove the line'))
    verified = verified_denials or {}
    for path, content in sorted(scanned['files'].items()):
        for line_of, sentence in _located(content):
            if is_denial(sentence) and sentence not in verified:
                findings.append(LintFinding(path, line_of(_denial_at(sentence)), 'denial', 'a sentence says the platform cannot do something; the engine '
                                            'may be able to (a write waits for a person\'s approval): reword it to say what '
                                            'happens instead'))
            for offset, rule, message in _broken_rules(sentence):
                findings.append(LintFinding(path, line_of(offset), rule, message))
        for line, tool in tool_references(content):
            if tool not in known_tools:
                findings.append(LintFinding(path, line, 'unknown_tool', f'names the tool {tool[:64]}, which the brain does not '
                                            'have: use a tool it has, or reword the step'))
    return SkillLint(name=name, description=skill.description, pin=scanned['pin'], body_words=words,
                     findings=tuple(findings), cautions=tuple(scanned['cautions']))


# ---- the catalog ------------------------------------------------------------------------------------------------------------

def catalog_chars(entries: Sequence[tuple[str, str]]) -> int:
    """The characters the always-visible skill list takes: each catalog line as the loader renders it, with its newline."""
    return sum(len(catalog_row(name, description)) + 1 for name, description in entries)


def lint_catalog(entries: Sequence[tuple[str, str]]) -> list[LintFinding]:
    """The checks of the whole list the brain will carry: (name, description) of every listed skill, built-in and added."""
    findings = []
    names = [name for name, _ in entries]
    if len(entries) > MAX_BRAIN_SKILLS:
        findings.append(LintFinding('catalog', 0, 'catalog_count', f'{len(entries)} skills; the brain carries at most '
                                    f'{MAX_BRAIN_SKILLS}: retire one first'))
    if len(set(names)) != len(names):
        findings.append(LintFinding('catalog', 0, 'catalog_names', 'two skills share a name; every name must be unique'))
    size = catalog_chars(entries)
    if size > CATALOG_CHAR_BUDGET:
        findings.append(LintFinding('catalog', 0, 'catalog_budget', f'the skill list is {size} characters; at most '
                                    f'{CATALOG_CHAR_BUDGET}: shorten descriptions or retire a skill'))
    return findings
