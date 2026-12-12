"""N1 (e2e golden bakery run 2): the agent is named by what the client calls it, not by a cut purpose line.

Run 2's chat page, Studio header, agent.yaml and README all showed "Answer bakery customers questions hours location": the
business name ("Nan-e Khoneh") was in the client's first message, but nothing recorded a name, so the purpose line was cut
at 60 characters (and the slug dropped its apostrophe and brackets). The designer now records the name with the existing
`record_setting` op (setting `name`, evidence the client's words); Home, the inbox, the blueprint and the export read it
after a person's own rename and propose_spec's design title, before the purpose line. A purpose line names the agent only
when its first sentence is short enough to be a title; a longer one is never cut (joint pass: "Sales Totals Helper gives the internal
sales team exact" read as a sentence stopped half-way), and the agent is "New agent" until it has a name.
"""
from agentogami.hosts.agent_home import _display_name, _purpose_title
from agentogami.hosts.client_export import exported_agent_name
from agentogami.hosts.product import ProductServices, principal_binding
from brain import designer_ops as ops
from test_purpose_and_name_from_build import LABELLED, _who

S1 = "Answer bakery customers' questions (hours, location, products, prices) from one page, in Persian and English."


def _draft(*entries):
    evidence = tuple(ops.EvidenceEntry(setting=setting, value=value, kind='client_words', evidence='Nan-e Khoneh',
                                       tile='purpose') for setting, value in entries)
    return ops.DraftState(spec={}, spec_hash='h', purpose_at='p', evidence=evidence)


def _write(products, wid, state):
    path = products.store()._proposal_path(wid, ops.DRAFT_PATH)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(ops.dumps(state), encoding='utf-8')


def test_the_name_the_designer_recorded_names_the_agent_and_a_persons_rename_still_wins(tmp_path):
    products = ProductServices(tmp_path / 'w')
    who = _who('c1')
    wid = products.create(who)
    products.store().write_file(wid, 'needs/user-needs.md', LABELLED, authority='brain')
    _write(products, wid, _draft(('purpose', 'You answer customers.'), ('name', 'Nan-e Khoneh Bakery')))
    assert _display_name(products, who, wid) == 'Nan-e Khoneh Bakery'
    assert _display_name(products, who, wid, derived=False, default='') == 'Nan-e Khoneh Bakery', 'the export uses it too'
    assert exported_agent_name('Nan-e Khoneh Bakery', 'agent') == 'nan-e-khoneh-bakery'
    _write(products, wid, _draft(('name', 'Old name'), ('name', 'Nan-e Khoneh Bakery assistant')))
    assert _display_name(products, who, wid) == 'Nan-e Khoneh Bakery assistant', 'the latest entry is the name'
    products.store().set_agent_name(wid, name='Shiraz bakery helper', principal=principal_binding(who))
    assert _display_name(products, who, wid) == 'Shiraz bakery helper', "the person's own name wins"


def test_no_recorded_name_or_an_unusable_one_falls_back_to_the_purpose_line(tmp_path):
    products = ProductServices(tmp_path / 'w')
    who = _who('c1')
    wid = products.create(who)
    products.store().write_file(wid, 'needs/user-needs.md', LABELLED, authority='brain')
    fallback = 'New agent'   # the purpose line's first sentence is longer than a title: never cut
    assert _display_name(products, who, wid) == fallback, 'no draft'
    _write(products, wid, _draft(('purpose', 'You answer customers.')))
    assert _display_name(products, who, wid) == fallback, 'a draft with no name'
    _write(products, wid, _draft(('name', 'Bakery‮helper')))
    assert _display_name(products, who, wid) == fallback, 'a bidi control is not a plain title (validate_design_title)'
    _write(products, wid, _draft(('name', 'x' * 200)))
    assert _display_name(products, who, wid) == fallback, 'longer than a name may be'
    products.store()._proposal_path(wid, ops.DRAFT_PATH).write_text('{not json', encoding='utf-8')
    assert _display_name(products, who, wid) == fallback, 'an unreadable draft names nothing'


def test_a_purpose_sentence_longer_than_a_title_is_never_cut_and_a_short_one_is_kept_whole():
    assert _purpose_title(S1) is None, 'not "Answer bakery customers\' questions", a sentence stopped half-way'
    assert _purpose_title('Sales Totals Helper gives the internal sales team exact totals from the weekly CSV.') is None
    assert _purpose_title('word ' * 20) is None
    assert _purpose_title('x' * 70) is None
    assert _purpose_title('word ' * 12) == ('word ' * 12).strip(), 'a first sentence of exactly the limit is a title'
    assert _purpose_title('Short purpose, kept whole.') == 'Short purpose, kept whole'
    assert _purpose_title("Answer the shop's questions (hours, prices).") == "Answer the shop's questions (hours, prices)"


def test_the_display_name_is_never_reported_as_an_untested_setting():
    settings, _ = ops.coverage_inputs(_draft(('purpose', 'You answer.'), ('name', 'Nan-e Khoneh Bakery')))
    assert settings == {'purpose': 'purpose'}
    assert ops.design_name(None) is None and ops.design_name(_draft(('purpose', 'x'))) is None
