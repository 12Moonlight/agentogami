"""A failed client-request case on the report card shows the platform's request criterion without the client's paragraph around it.

Joint pass: every failed request case on Advanced > Tests repeated the client's whole first message under "The answer should" (the
platform's request criterion quotes the request and then the client's words around it). The card quotes the request itself; the
stored case and what the judge reads are unchanged.
"""
from agentogami.capabilities.quality.models import request_criterion
from agentogami.hosts.report_card_routes import _report_expected

OPENING = ('Answer common questions for customers of a made-up shoe repair shop. Use these facts: open Monday to Friday, 8:30-17:00; '
           'resoling a pair of shoes costs $45.')
QUOTE = 'open Monday to Friday, 8:30-17:00'


def test_the_request_criterion_is_shown_without_the_clients_words_around_it_and_other_criteria_as_they_are():
    criteria = [request_criterion(QUOTE, OPENING), 'Keeps the answer short and friendly']
    kind, lines = _report_expected({'criteria': criteria})
    assert kind == 'criteria'
    assert lines == (f'The answer does what the client\'s own words ask, in the part this test is about: "{QUOTE}"',
                     'Keeps the answer short and friendly')
    assert all('resoling' not in line for line in lines)


def test_an_answer_or_a_behaviour_is_shown_as_before():
    assert _report_expected({'answer': 'Refunds take 30 days.'}) == ('answer', ('Refunds take 30 days.',))
    assert _report_expected(None) == ('unknown', ())
