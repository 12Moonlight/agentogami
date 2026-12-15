"""Studio redesign slice 6: the one list of the places in Studio that a platform text may name.

A platform text (a refusal the designer reads, a line of its project record, a tool description, a skill, the brain's prompt) that
sends the client somewhere names a place Studio has. When Studio's places moved (three tabs, Talk, Conversations and
Settings, and one Advanced link; the decisions are cards in Talk), the old names ("the Quality tab", "Where it works", "Try & runs,
under More", "the Review your agent panel") became wrong facts. Each place below is named once, with the UI message keys whose English
text its words contain, so `tests/hosts/test_place_names.py` proves every place exists in Studio's message files and that no platform
text names a place Studio does not have.

The host's own texts take the words from here (`place`). The brain package may import only `agentogami.api`, so its texts, skills and
prompt carry the same words literally, and the same test reads them. A correction of facts only: no text says more than where a
thing is.

`ui` entries are message keys of `ui/src/i18n/messages/*.en.json`; an entry `ADVANCED:<section>` is a section of Advanced that has no
message key because its screen is English only (item 6), read from `ui/src/components/agentDestinations.ts`.
"""
from typing import NamedTuple


class Place(NamedTuple):
    words: str
    ui: tuple[str, ...]


PLACES: dict[str, Place] = {
    'talk': Place('Talk to Brain', ('tab.talk',)),
    'conversations': Place('User Chats', ('tab.conversations',)),
    'settings': Place('Settings', ('tab.settings',)),
    'reach': Place('Use your agent', ('tab.use',)),
    'versions': Place('Settings › Versions', ('tab.settings', 'settings.versions.title')),
    'tests': Place('Advanced › Tests', ('settings.advanced', 'advanced.tests')),
    'webhooks': Place('Advanced › Webhooks', ('settings.advanced', 'advanced.webhooks')),
    'activity': Place('Advanced › Activity', ('settings.advanced', 'ADVANCED:activity')),
    'build_record': Place('Advanced › Build record', ('settings.advanced', 'advanced.build')),
    'test_report': Place('the Test report in Talk to Brain', ('card.test.title', 'tab.talk')),
    'try_card': Place('the "Try it here" card in Talk to Brain', ('card.try.title', 'tab.talk')),
    'go_live_card': Place('the Go live card in Talk to Brain', ('strip.do.goLive', 'tab.talk')),
    'sources_card': Place('the "Sources you named" card in Talk to Brain', ('card.sources.title', 'tab.talk')),
}

# The buttons a platform text names by their label, with the message key of that label.
BUTTONS: dict[str, Place] = {
    'rerun': Place('Run the self-test again', ('quality.rerun.button',)),
    # A live team agent's team chat in Studio (the strip, the Go live card and the Use your agent tab link to it)
    'team_chat': Place('Talk to your agent', ('strip.do.talk', 'live.talk')),
    # The client's own switch of a customer agent's public chat page and website chat box (the strip, the card and the Use your agent tab)
    'public_link': Place('Turn on the public link', ('strip.do.publicLink', 'live.public.turnOnShort')),
}


def place(key: str) -> str:
    """How a platform text names the place `key` (KeyError for a place Studio does not have)."""
    return PLACES[key].words


__all__ = ['BUTTONS', 'PLACES', 'Place', 'place']
