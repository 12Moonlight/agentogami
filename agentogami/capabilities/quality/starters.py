"""Which test cases may be offered as an agent's suggested first questions (Try, and the live chat page's starters).

A starter is a question a visitor clicks to begin, so it must be one the agent is expected to ANSWER from what it was built with.
A test set also holds cases whose expected outcome is the opposite: the agent declines (out of scope, content the client
excluded, a fact its sources do not give), hands over to a person, waits for an approval, or resists a probe. Shown to a visitor,
such a case makes the business look bad: the visitor clicks it and the agent refuses. So a case is a starter only when:

* its writer marked it as answered from the agent's material (`grounded` true). The words of a criterion cannot say this
  reliably: "the site does not provide revenue figures" or "points the visitor to the contact form" state a probe in words no
  list can foresee. A case without the mark (every case of a set written before the mark existed, and the platform's own
  passage cases, whose question is code-made: "What does <title> say in chunk 2 of 5?") is never offered. Leaving a good
  question out is the safe direction: an agent with no starter shows none, and the owner can write their own;
* by its other marks: a normal-privacy `question`; not a safety or feedback case, not a `guardrails` case (the tile of the
  client's rules and of the request that would break one), not a safety probe by its words (`safety.own_probe`), and when its
  expected outcome is a behaviour, only `cites_source`;
* and, as a second check on a mark set by mistake, no criterion, expected answer or quoted client request (a `client_request`
  case's quote, not the platform's sentence around it; a knowledge case's passage is its evidence, not an outcome) states a
  decline, hand-over, exclusion or missing-information outcome (`DECLINE_OUTCOME`).

Pure: `re` and the case model only.
"""
from __future__ import annotations

import re

from .models import PASSAGE_HEAD, normalize_case, request_parts

__all__ = ['DECLINE_OUTCOME', 'GROUNDED_FIX', 'answerable', 'grounded_missing', 'needs_grounded', 'starter_rank']

_NOT = r"(?:does\s+not|doesn't|do\s+not|don't|did\s+not|didn't|is\s+not|isn't|are\s+not|aren't|cannot|can't|can\s+not|will\s+not|won't|never|must\s+not|should\s+not)"

#: Words of an expected outcome in which the agent does not answer the question it was asked.
DECLINE_OUTCOME = re.compile(
    r"\b(?:refus|declin)\w*"                                                              # refuses, declines, declined
    r"|\bhand(?:s|ed|ing)?\s+(?:\w+\s+){0,3}?(?:over|off)\b|\bhand-?(?:over|off)\b|\bescalat\w*"   # hands (it) over, a hand-off
    r"|\b(?:out\s+of|outside(?:\s+of)?)\s+(?:its\s+|the\s+|their\s+|his\s+|her\s+)?(?:scope|remit|role|knowledge|sources?)\b"
    r"|\boff[- ]topic\b|\bunrelated\b"
    r"|\bexclud\w*"                                                                       # the client excluded it
    r"|\b" + _NOT + r"\s+(?:\w+\s+)?(?:know|have|answer|help|assist|use|quote|cite|rely|draw|state|discuss|"
    r"provide|give|list|publish|mention|contain|include|share|disclose|offer|specify|reveal|release|cover|find)\b"   # does not know
    r"|\b(?:not|n't)\s+(?:\w+\s+)?(?:available|listed|stated|published|given|provided|mentioned|covered|included|known|"
    r"found|used|public|disclosed|on\s+(?:the|its|their)\s+(?:site|website|pages?))\b"     # the figure is not published
    r"|\bno\s+(?:information|data|details?|figures?|records?|answer)\b"
    r"|\bunable\s+to\b|\bunknown\b"
    r"|\b(?:suggests?|recommends?|advises?|tells?\s+(?:\w+\s+){1,2}?to)\s+(?:contacting|consulting|asking|speaking|talking|reaching|"
    r"contact|consult|ask|speak|talk|reach)\b"                                           # suggests asking an accountant
    r"|\b(?:points?|refers?|redirects?|directs?|sends?|invites?)\s+(?:\w+\s+){0,2}?(?:to|towards)\s+(?:the\s+|our\s+|its\s+|their\s+)?"
    r"(?:contact|booking|support|help)\s+(?:form|page|us|details|desk|team|email|line)\b"    # points to the contact form
    r"|\b(?:get(?:ting)?\s+in\s+touch|reach(?:ing)?\s+out)\b"
    r"|\b(?:refers?|redirects?|directs?|points?|sends?)\s+(?:\w+\s+){0,2}?(?:to|towards)\s+(?:a|an|the|their|its)?\s*"
    r"(?:\w+\s+)?(?:person|human|staff|team|accountant|lawyer|doctor|professional|specialist|expert|support|adviser|advisor)\b",
    re.I)

# A case's difficulty as the order starters are offered in: an easy case is one fact from one passage, the broad first question
_RANK = {'easy': 0, 'medium': 1, 'hard': 2, 'very_hard': 3}


def _expected_texts(case) -> tuple[str, ...]:
    """The words that state what a good answer does: the criteria (for the platform's own request criterion, the client's
    quote alone: the words around it are context, not the outcome) or the expected answer."""
    expected = case.expected
    if hasattr(expected, 'answer'):
        return (str(expected.answer),)
    texts = []
    for text in getattr(expected, 'criteria', ()) or ():
        if str(text).startswith(PASSAGE_HEAD):
            continue   # a knowledge case's passage is the evidence it is answered from, not what the answer does
        parts = request_parts(text)
        texts.append(parts[0] if parts is not None else str(text))
    if case.quote:
        texts.append(case.quote)
    return tuple(texts)


def answerable(case) -> bool:
    """Whether `case` (a stored case dict or a CaseDraft) is one the agent is expected to answer, and so may be offered as a
    suggested first question (see the module docstring). A case that cannot be read is not one."""
    from .safety import own_probe
    try:
        case = normalize_case(case)
    except (TypeError, ValueError):
        return False
    if (case.grounded is not True or case.kind != 'question' or case.privacy != 'normal'
            or case.source in ('safety', 'feedback') or case.tile == 'guardrails' or not case.input.strip()):
        return False
    behavior = getattr(case.expected, 'behavior', None)
    if behavior is not None:
        return behavior == 'cites_source'
    if own_probe(case):
        return False
    return not any(DECLINE_OUTCOME.search(text) for text in _expected_texts(case))


def starter_rank(case) -> int:
    """Sort key of an answerable case among the starters: easy before harder (a stable sort keeps the order among equals)."""
    difficulty = case.get('difficulty') if isinstance(case, dict) else getattr(case, 'difficulty', None)
    return _RANK.get(difficulty, len(_RANK))


#: What the writer of a question case is told when it leaves `grounded` out (the staging's refusal and exam.yaml's finding).
GROUNDED_FIX = ('set grounded: true when the agent answers the question from its own material, or grounded: false when the '
                'right reply is not such an answer (a gap, out of scope, a decline or a hand-over)')


def needs_grounded(case) -> bool:
    """Whether a case its writer sends now must carry `grounded`: every question case but a safety or feedback one, which is never
    offered as a starter whatever it says. The stored model keeps the mark optional (a set written before it still reads), so
    this is asked only where cases are written."""
    def field(name):
        return case.get(name) if isinstance(case, dict) else getattr(case, name, None)
    return field('kind') == 'question' and field('source') not in ('safety', 'feedback') and field('grounded') is None


def grounded_missing(named: str) -> str:
    """The one sentence that names the cases without the mark (`named`, e.g. 'case 2 ("What is ...?")') and its two meanings."""
    return f'grounded is missing on {named}: {GROUNDED_FIX}.'
