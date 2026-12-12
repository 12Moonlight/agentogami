"""Lane A (designer journey) D6, D14, D15 under .

D6: the Purpose tile never became verified, because the blueprint wanted the old `user_confirmed` purpose record. Under the client's approval of the build card is the purpose confirmation (hosts/brain_designer_facts.py reads it the same way):
the tile is verified when the committed build was approved by its owner and the purpose line it showed is the current S1.
D14: an agent whose design was typed (no `propose_spec`, so no design title) stayed "New agent"; it is named by its purpose.
D15: the designer writes the purpose as "S1: ..." into the note `- [S1] ...`, and the card showed the label twice.
No live model: the designer is scripted.
"""
import json

import pytest

from clients.brain.test_asgi_brain import brain_api_db, brain_client, _headers, _who  # noqa: F401
from test_api import api_db, no_network  # noqa: F401
from test_brain_mounting_union import _serve
from test_quality_native import approve_card, build_call, built, configured
from agentogami.testing.census.models import CensusTransport, Text
from agentogami.testing.db import run_async

LABELLED = '- [S1] S1: An FAQ helper that answers Blue Door Cafe customers about hours and delivery\n- [S2] Keep it brief.\n'
PURPOSE = 'An FAQ helper that answers Blue Door Cafe customers about hours and delivery'


async def _tiles(api, wid):
    body = (await api.get(f'/api/workspaces/{wid}/blueprint', headers=_headers())).json()
    return {tile['key']: tile for tile in body['tiles']}, body


@pytest.mark.postgres
def test_the_build_cards_approval_verifies_the_purpose_tile_and_the_card_shows_no_record_label(
        brain_api_db, brain_client, tmp_path):
    settings, client, products = configured(brain_api_db, tmp_path, brain_client)
    wid = products.create(_who(settings.client_id))
    products.store().write_file(wid, 'needs/user-needs.md', LABELLED, authority='brain')
    model = CensusTransport('anthropic', [build_call(products, wid), Text('Built')])

    async def scenario():
        async with _serve(settings, client, products, model) as (api, kernel):
            assert (await api.put(f'/api/workspaces/{wid}/sessions/brain:{wid}/mode', headers=_headers(),
                json={'selected_mode': 'work'})).status_code == 200
            tiles, _ = await _tiles(api, wid)
            assert tiles['purpose']['state'] == 'drafted', 'saved needs, no build yet'
            card = await built(api, kernel, wid, 'purpose-tile')
            shown = json.loads(card['description'])
            assert shown['card']['purpose'] == PURPOSE, 'the record label is not part of the purpose the card shows'
            tiles, body = await _tiles(api, wid)
            assert tiles['purpose']['state'] == 'verified', tiles['purpose']
            assert 'confirmed' in tiles['purpose']['summary'].lower()
            assert body['ready_count'] >= 1 and not any(item.startswith('Purpose') for item in body['missing'])
    run_async(scenario())


@pytest.mark.postgres
def test_a_purpose_line_changed_after_the_card_showed_it_is_not_confirmed_until_a_card_shows_the_new_one(
        brain_api_db, brain_client, tmp_path):
    settings, client, products = configured(brain_api_db, tmp_path, brain_client)
    wid = products.create(_who(settings.client_id))
    # a needs file without [S] statements is its own purpose line, which a test can change (records.purpose_of)
    products.store().write_file(wid, 'needs/user-needs.md', PURPOSE + '\n', authority='brain')
    model = CensusTransport('anthropic', [build_call(products, wid), Text('Built')])

    async def scenario():
        async with _serve(settings, client, products, model) as (api, kernel):
            assert (await api.put(f'/api/workspaces/{wid}/sessions/brain:{wid}/mode', headers=_headers(),
                json={'selected_mode': 'work'})).status_code == 200
            await built(api, kernel, wid, 'purpose-stale')
            tiles, _ = await _tiles(api, wid)
            assert tiles['purpose']['state'] == 'verified'
            products.store().write_file(wid, 'needs/user-needs.md', PURPOSE + ' and staff\n', authority='brain')
            tiles, _ = await _tiles(api, wid)
            assert tiles['purpose']['state'] == 'drafted', tiles['purpose']
    run_async(scenario())


@pytest.mark.postgres
def test_a_peers_decision_on_the_build_card_does_not_confirm_the_owners_purpose(brain_api_db, brain_client, tmp_path):
    from test_brain_mounting_union import _turn
    settings, client, products = configured(brain_api_db, tmp_path, brain_client)
    wid = products.create(_who(settings.client_id))
    products.store().write_file(wid, 'needs/user-needs.md', PURPOSE + '\n', authority='brain')
    model = CensusTransport('anthropic', [build_call(products, wid), Text('Built')])

    async def scenario():
        async with _serve(settings, client, products, model) as (api, kernel):
            assert (await api.put(f'/api/workspaces/{wid}/sessions/brain:{wid}/mode', headers=_headers(),
                json={'selected_mode': 'work'})).status_code == 200
            run = await _turn(api, kernel, wid, 'peer-purpose')
            [card] = (await api.get('/api/approvals', headers=_headers('bob'))).json()
            decided = await api.post(f"/api/approvals/{card['approval_id']}", headers=_headers('bob'),
                json={'decision': 'approve', 'revision': card['revision']})
            # The server refuses a peer's decision by name; the card stays the owner's to decide
            assert decided.status_code == 403 and 'u2' in decided.json()['detail'], decided.text
            assert not products.store().status(wid).get('spec_ref'), 'a refused decision builds nothing'
            tiles, _ = await _tiles(api, wid)
            assert tiles['purpose']['state'] == 'needs_you', "the card still waits for the owner; nothing is confirmed"
    run_async(scenario())


def test_the_record_label_is_not_part_of_the_purpose_shown_and_its_reference_is_unchanged():
    import hashlib
    from brain.records import purpose_of
    shown, ref = purpose_of(b'- [S1] S1: Answer cafe questions\n- [S2] Be brief\n')
    assert shown == 'Answer cafe questions'
    assert ref == 'sha256:' + hashlib.sha256(b'S1: Answer cafe questions').hexdigest(), 'confirmations bind the stored line'
    for written in ('S1: Answer cafe questions', 'S1 - Answer cafe questions', ' s1) Answer cafe questions',
                    'Answer cafe questions'):
        assert purpose_of(f'- [S1] {written}\n'.encode())[0] == 'Answer cafe questions', written
    assert purpose_of(b'- [S1] S10 cafes want answers\n')[0] == 'S10 cafes want answers', 'a word that starts with S1 stays'
    assert purpose_of(b'- [S1] S1:\n')[0] == 'S1:', 'a label with nothing after it is not stripped to empty'
    legacy = b'A needs file with no S statements is its own purpose\n'
    assert purpose_of(legacy)[0] == legacy.decode()


def test_an_agent_with_a_typed_design_is_named_by_its_purpose_until_the_person_renames_it(tmp_path):
    from agentogami.hosts.agent_home import _display_name, _purpose_title
    from agentogami.hosts.product import ProductServices, principal_binding
    products = ProductServices(tmp_path / 'w')
    who = _who('c1')
    wid = products.create(who)
    assert _display_name(products, who, wid) == 'New agent', 'nothing written yet'
    products.store().write_file(wid, 'needs/user-needs.md', LABELLED, authority='brain')
    # N1 (bakery run 2), joint pass: a purpose sentence longer than a title is never cut, so the agent stays "New agent" until it is named
    assert _display_name(products, who, wid) == 'New agent'
    assert _display_name(products, who, wid, derived=False, default='') == '', 'an export names only what a person named'
    products.store().set_agent_name(wid, name='Cafe helper', principal=principal_binding(who))
    assert _display_name(products, who, wid) == 'Cafe helper', 'the person\'s name wins'
    assert _purpose_title('I run Blue Door Cafe. Customers keep asking about hours.') == 'I run Blue Door Cafe'
    assert _purpose_title('Answer questions\nabout returns') == 'Answer questions'
    assert _purpose_title('دستیار کافه. باقی') == 'دستیار کافه'
    assert _purpose_title('   ') is None and _purpose_title('...') is None
