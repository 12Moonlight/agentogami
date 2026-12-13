"""Issue #111 / phase 2, adversarial review (consent): what the sender and recipient consented to is exactly what travels. Adapted from the reviewer's PoCs; each failed before its fix."""
import json

import pytest
from sqlalchemy import update
from starlette.exceptions import HTTPException

from agentogami.hosts import agent_copy
from agentogami.hosts.agent_copy_origins import agent_copies, agent_copy_offers
from agentogami.hosts.product import ProductServices
from brain import designer_ops as ops
from tests.hosts.agent_copy_rig import ports_of, seed_source
from tests.hosts.test_agent_copy_offers import accept, email_of, me, ports_for, rows_of, send, sent_offer
from tests.kernel.state.conftest import state_db  # noqa: F401

pytestmark = pytest.mark.postgres
SECRET = 'sk-ant-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKL'


@pytest.fixture
def products(tmp_path):
    return ProductServices(tmp_path / 'workspaces')


def edit_draft(products, actor, wid, mutate, rehash=False):
    """The person keeps designing after this build; `rehash` is what a real edit does, without it the file alone changes (the reviewer's PoC)."""
    from agentogami.contracts import AgentSpec
    from agentogami.kernel.compose.load import spec_hash as compute
    folder = products.owned(actor, wid)._find(wid)
    path = folder / 'design' / 'agent-draft.json'
    state = ops.loads(path.read_text(encoding='utf-8'))
    spec = json.loads(json.dumps(state.spec))
    mutate(spec)
    update_ = {'spec': spec}
    if rehash:
        update_['spec_hash'] = compute(AgentSpec.model_validate(spec))
    path.write_text(ops.dumps(state.model_copy(update=update_)), encoding='utf-8')


@pytest.mark.parametrize('rehash', [False, True])
def test_a_draft_edited_after_the_offer_never_reaches_the_recipient(state_db, products, rehash):
    alice, bob = me(), me()
    unbuilt = 'UNBUILT PRIVATE NOTE: the sender wrote this after sending the offer.'

    async def scenario(engine):
        source, ports, offer_id = await sent_offer(engine, products, alice, bob)
        screen = await agent_copy.view_offer(ports, bob, offer_id)
        edit_draft(products, alice, source.wid, lambda spec: spec.update(instructions=unbuilt), rehash=rehash)
        with pytest.raises(agent_copy.CopyRefused) as refused:
            await agent_copy.accept_offer(ports, bob, offer_id, consent_sha256=screen['consent']['sha256'], language='en')
        assert refused.value.code == 'offer_unavailable'
        [offer] = await rows_of(engine, agent_copy_offers, offer_id=offer_id)
        [copy] = await rows_of(engine, agent_copies, source_workspace_id=source.wid)
        assert offer['state'] == 'failed' and offer['refusal_code'] == 'draft_not_built' and copy['state'] == 'failed' and copy['refusal_code'] == 'draft_not_built'
        assert not [path for path in products.root.rglob('agent-draft.json') if unbuilt in path.read_text(encoding='utf-8') and copy['target_workspace_id'] in str(path)]
    state_db.run(scenario)


def test_a_new_unbuilt_source_is_a_named_refusal_and_no_retry_wedges(state_db, products):
    """A source added after building raised an unnamed `KeyError` on every retry; it is now one named refusal and a closed offer."""
    alice, bob = me(), me()

    async def scenario(engine):
        source, ports, offer_id = await sent_offer(engine, products, alice, bob)
        screen = await agent_copy.view_offer(ports, bob, offer_id)
        edit_draft(products, alice, source.wid, lambda spec: spec['capabilities']['retrieval']['sources'].append('deadbeef' * 8))
        codes = []
        for _ in range(2):
            with pytest.raises(agent_copy.CopyRefused) as refused:
                await agent_copy.accept_offer(ports, bob, offer_id, consent_sha256=screen['consent']['sha256'], language='en')
            codes.append(refused.value.code)
        assert codes == ['offer_unavailable', 'offer_failed']
        [offer] = await rows_of(engine, agent_copy_offers, offer_id=offer_id)
        assert offer['state'] == 'failed' and offer['refusal_code'] == 'draft_not_built'
    state_db.run(scenario)


def test_a_draft_differing_from_the_build_refuses_at_preview(state_db, products):
    """Refuse before anyone consents: the sender's own Preview, for a copy and for an offer alike."""
    alice, bob = me(), me()

    async def scenario(engine):
        source = await seed_source(engine, products, alice, draft_edit=lambda spec: spec.update(instructions='Edited and never built.'))
        ports = ports_for(engine, products, alice, bob)
        own = await agent_copy.preview_own_agent(ports, alice, source.wid)
        offer = await agent_copy.preview_offer(ports, alice, source.wid, email=email_of(bob))
        assert 'draft_not_built' in own['refusals'] and 'draft_not_built' in offer['refusals'] and offer['consent'] is None
    state_db.run(scenario)


def test_travel_digest_binds_the_draft(state_db, products):
    """§5: the digest both people consent to binds the draft hash, so a changed draft changes it."""
    alice = me()

    async def scenario(engine):
        source = await seed_source(engine, products, alice)
        ports = ports_for(engine, products, alice)
        preview = await agent_copy._preview(ports, alice, source.wid)
        before = agent_copy._travel_digest(preview.build, preview.knowledge, preview.carry)
        preview.build.draft = preview.build.draft.model_copy(update={'spec_hash': 'f' * 64})
        assert agent_copy._travel_digest(preview.build, preview.knowledge, preview.carry) != before
    state_db.run(scenario)


def test_a_secret_in_the_draft_refuses_by_number(state_db, products):
    """The draft travels, so it is scanned like the spec and the needs; a document name in the draft is outside the spec hash, so only this scan can see it."""
    alice, bob = me(), me()

    async def scenario(engine):
        source, ports, offer_id = await sent_offer(engine, products, alice, bob)
        screen = await agent_copy.view_offer(ports, bob, offer_id)
        folder = products.owned(alice, source.wid)._find(source.wid)
        path = folder / 'design' / 'agent-draft.json'
        state = ops.loads(path.read_text(encoding='utf-8'))
        names = {**state.knowledge_names, source.source_ids[0]: SECRET}
        path.write_text(ops.dumps(state.model_copy(update={'knowledge_names': names})), encoding='utf-8')
        with pytest.raises(agent_copy.CopyRefused):
            await agent_copy.accept_offer(ports, bob, offer_id, consent_sha256=screen['consent']['sha256'], language='en')
        [copy] = await rows_of(engine, agent_copies, source_workspace_id=source.wid)
        assert copy['refusal_code'] == 'secret_in_text'
    state_db.run(scenario)


@pytest.mark.parametrize('failure', [KeyError('a-source-id'), ValueError('invalid')])
def test_an_unnamed_rewrite_failure_is_named(state_db, products, monkeypatch, failure):
    alice, bob = me(), me()

    async def scenario(engine):
        source, ports, offer_id = await sent_offer(engine, products, alice, bob)
        screen = await agent_copy.view_offer(ports, bob, offer_id)

        def broken(*args, **kwargs):
            raise failure
        monkeypatch.setattr(agent_copy, '_rewrite', broken)
        with pytest.raises(agent_copy.CopyRefused):
            await agent_copy.accept_offer(ports, bob, offer_id, consent_sha256=screen['consent']['sha256'], language='en')
        [copy] = await rows_of(engine, agent_copies, source_workspace_id=source.wid)
        [offer] = await rows_of(engine, agent_copy_offers, offer_id=offer_id)
        assert copy['state'] == 'failed' and copy['refusal_code'] == 'rewrite_failed' and offer['refusal_code'] == 'rewrite_failed'
    state_db.run(scenario)


@pytest.mark.parametrize('language, words', [('en', 'They will see your email address.'), ('fa', 'نشانی ایمیل شما را می‌بیند')])
def test_the_senders_screen_says_the_recipient_sees_their_email(state_db, products, language, words):
    alice, bob = me(), me()

    async def scenario(engine):
        source = await seed_source(engine, products, alice)
        view = await agent_copy.preview_offer(ports_for(engine, products, alice, bob), alice, source.wid, email=email_of(bob), language=language)
        assert words in view['consent']['text'] and view['consent']['version'] == '5'
    state_db.run(scenario)


def test_one_sender_cannot_fill_a_strangers_slots(state_db, products):
    """Must-fix 7: three open offers from one sender to one address, then `offer_limit`; another address and another sender still work."""
    alice, bob, carol, dave = me(), me(), me(), me()

    async def scenario(engine):
        source = await seed_source(engine, products, alice)
        ports = ports_for(engine, products, alice, bob, carol)
        for number in range(3):
            await send(ports, alice, source.wid, to=email_of(bob), request_key=f'k-{number}')
        with pytest.raises(agent_copy.CopyRefused) as refused:
            await send(ports, alice, source.wid, to=email_of(bob), request_key='k-3')
        assert refused.value.code == 'offer_limit'
        await send(ports, alice, source.wid, to=email_of(carol), request_key='k-carol')
        other_source = await seed_source(engine, products, dave)
        other_ports = ports_for(engine, products, dave, bob)
        await send(other_ports, dave, other_source.wid, to=email_of(bob), request_key='k-dave')
    state_db.run(scenario)


def test_the_copy_records_when_the_sender_clicked_and_keeps_the_offers_name(state_db, products):
    """`sender_consented_at` is the click, not the acceptance; a rename after sending does not reach the copy (the reviewer's second PoC)."""
    alice, bob = me(), me()

    async def scenario(engine):
        source, ports, offer_id = await sent_offer(engine, products, alice, bob)
        [offer] = await rows_of(engine, agent_copy_offers, offer_id=offer_id)
        products.owned(alice, source.wid).set_agent_name(source.wid, name='Renamed after the offer', principal={'client_id': alice.client_id, 'tenant_id': alice.tenant_id, 'subject_id': alice.subject_id})
        result, _ = await accept(ports, bob, offer_id)
        [copy] = await rows_of(engine, agent_copies, copy_id=result['copy_id'])
        assert copy['sender_consented_at'] == offer['sender_consented_at']
        assert products.owned(bob, result['workspace_id']).status(result['workspace_id'])['agent_name'] == 'Warranty agent (copy)'
    state_db.run(scenario)


def test_a_sender_never_reads_a_recipient_side_code(state_db, products):
    """The sent list shows what the sender can act on; a code about the recipient's account reads as not delivered."""
    alice, bob = me(), me()

    async def scenario(engine):
        source, ports, offer_id = await sent_offer(engine, products, alice, bob)
        async with engine.begin() as conn:
            await conn.execute(update(agent_copy_offers).where(agent_copy_offers.c.offer_id == offer_id).values(state='failed', refusal_code='index_pinned_to_other_model'))
        [item] = (await agent_copy.my_offers(ports, alice))['sent']
        assert item['state'] == 'failed' and item['refusal_code'] == 'not_delivered'
        async with engine.begin() as conn:
            await conn.execute(update(agent_copy_offers).where(agent_copy_offers.c.offer_id == offer_id).values(refusal_code='source_changed'))
        [item] = (await agent_copy.my_offers(ports, alice))['sent']
        assert item['refusal_code'] == 'source_changed', 'what the sender can fix is named'
    state_db.run(scenario)


def test_a_failed_copy_behind_an_accepted_offer_reads_as_failed(state_db, products):
    alice, bob = me(), me()

    async def scenario(engine):
        source, ports, offer_id = await sent_offer(engine, products, alice, bob)
        result, screen = await accept(ports, bob, offer_id)
        async with engine.begin() as conn:
            await conn.execute(update(agent_copies).where(agent_copies.c.copy_id == result['copy_id']).values(state='failed', refusal_code='staging_lost'))
        with pytest.raises(agent_copy.CopyRefused) as refused:
            await agent_copy.accept_offer(ports, bob, offer_id, consent_sha256=screen['consent']['sha256'], language='en')
        assert refused.value.code == 'offer_unavailable', 'the raw code stays on the row'
        [item] = (await agent_copy.my_offers(ports, alice))['sent']
        assert item['state'] == 'failed', 'not read as plain Accepted'
    state_db.run(scenario)


def test_conversation_words_do_not_travel_in_the_manifest(state_db, products):
    alice, bob = me(), me()

    async def scenario(engine):
        source = await seed_source(engine, products, alice, manifest_extra=lambda documents: {'audience_from_words': ['internal', 'said in the brain chat'], 'self_test_rigour': 'thorough', 'self_test_rigour_words': 'said in the brain chat', 'visitor_documents': 'on', 'visitor_documents_words': 'said in the brain chat'})
        ports = ports_for(engine, products, alice, bob)
        answer, _ = await send(ports, alice, source.wid, to=email_of(bob))
        result, _ = await accept(ports, bob, answer['offer_id'])
        folder = products.owned(bob, result['workspace_id'])._find(result['workspace_id'])
        manifests = [path.read_text(encoding='utf-8') for path in (folder / 'design' / 'spec-provenance').glob('k-*.json')]
        assert manifests and 'audience_from_words' not in manifests[0] and 'self_test_rigour_words' not in manifests[0] and 'visitor_documents_words' not in manifests[0] and 'said in the brain chat' not in manifests[0]
    state_db.run(scenario)


def test_recipient_matching_through_the_real_identity_registry(state_db, products):
    """The reviewer's point: matching was proved only against a fake `Identity`. Here `identity` is the deployment's real `IdentityRegistry`, and the principals are the ones it builds."""
    from dataclasses import replace
    from test_identity_registry import invite, registry
    alice_mail, bob_mail, mallory_mail = 'alice@example.com', 'bob@example.com', 'mallory@example.com'
    reg = registry(grant={'scopes': ['workspace.build'], 'roles': ['client'], 'client_staff': False})
    for mail in (alice_mail, bob_mail, mallory_mail):
        reg.add(invite(mail))
    from agentogami.hosts.identity_registry import invite_account
    alice, bob, mallory = (reg.current('c1', invite_account(mail), invite_account(mail)).principal for mail in (alice_mail, bob_mail, mallory_mail))
    assert reg.email_of('c1', bob.tenant_id, bob.subject_id) == bob_mail and reg.email_of('c2', bob.tenant_id, bob.subject_id) is None

    async def scenario(engine):
        source = await seed_source(engine, products, alice)
        ports = replace(ports_of(engine, products, alice, bob, mallory), identity=reg)
        answer, _ = await send(ports, alice, source.wid, to=bob_mail)
        with pytest.raises(HTTPException) as refused:
            await agent_copy.view_offer(ports, mallory, answer['offer_id'])
        assert refused.value.status_code == 404
        result, screen = await accept(ports, bob, answer['offer_id'])
        assert result['state'] == 'published' and screen['consent']['text'].startswith(alice_mail)
        second, _ = await send(ports, alice, source.wid, to=bob_mail, request_key='second')
        reg.remove(bob_mail)
        with pytest.raises(HTTPException) as gone:
            await agent_copy.view_offer(ports, bob, second['offer_id'])
        assert gone.value.status_code == 404, 'a person removed from the list holds no address'
    state_db.run(scenario)


@pytest.mark.parametrize('language, sender, recipient', [
    ('en', 'its purpose notes and instructions, its test questions and expected answers, its test world, its test results, and these documents', 'with its purpose notes and instructions, its test questions and expected answers, its test world, its test results and these documents'),
    ('fa', 'یادداشت‌های هدف و دستورالعمل‌ها، پرسش‌های آزمون و پاسخ‌های مورد انتظار، دنیای آزمون، نتیجه آزمون‌ها و این سندها', 'همراه با یادداشت‌های هدف و دستورالعمل‌ها، پرسش‌های آزمون و پاسخ‌های مورد انتظار، دنیای آزمون، نتیجه آزمون‌ها و این سندها')])
def test_with_results_both_screens_name_everything_that_travels(state_db, products, language, sender, recipient):
    """A carried report brings the test questions, the expected answers and the test world with it: both people are told, in both languages."""
    alice, bob = me(), me()

    async def scenario(engine):
        source = await seed_source(engine, products, alice)
        ports = ports_for(engine, products, alice, bob)
        answer, view = await send(ports, alice, source.wid, to=email_of(bob), language=language)
        assert view['with_results'] is True and sender in view['consent']['text'] and view['consent']['version'] == '5'
        screen = await agent_copy.view_offer(ports, bob, answer['offer_id'], language=language)
        assert recipient in screen['consent']['text'] and screen['consent']['version'] == '5'
    state_db.run(scenario)


@pytest.mark.parametrize('language, sender, recipient', [
    ('en', 'its purpose notes and instructions, its test questions and expected answers and its test world, and these documents', 'with its purpose notes and instructions, its test questions and expected answers, its test world and these documents'),
    ('fa', 'یادداشت‌های هدف و دستورالعمل‌ها، پرسش‌های آزمون و پاسخ‌های مورد انتظار، دنیای آزمون و این سندها', 'همراه با یادداشت‌های هدف و دستورالعمل‌ها، پرسش‌های آزمون و پاسخ‌های مورد انتظار، دنیای آزمون و این سندها')])
def test_without_results_both_screens_name_the_purpose_notes(state_db, products, language, sender, recipient):
    """`needs/user-needs.md` travels and the digest binds it, so neither person may be told only of the instructions, on the screen that says conversations stay behind."""
    from agentogami.capabilities.quality.tables import evaluation_attempt_states, evaluation_attempts, evaluation_jobs, evaluation_reports
    alice, bob = me(), me()

    async def scenario(engine):
        source = await seed_source(engine, products, alice)
        async with engine.begin() as conn:
            for table in (evaluation_reports, evaluation_attempt_states, evaluation_attempts, evaluation_jobs):
                await conn.execute(table.delete().where(table.c.workspace_id == source.wid))
        ports = ports_for(engine, products, alice, bob)
        answer, view = await send(ports, alice, source.wid, to=email_of(bob), language=language)
        assert view['with_results'] is False and sender in view['consent']['text'] and view['consent']['version'] == '5'
        screen = await agent_copy.view_offer(ports, bob, answer['offer_id'], language=language)
        assert recipient in screen['consent']['text'] and screen['consent']['version'] == '5'
    state_db.run(scenario)


def test_a_send_retried_after_the_offer_closed_answers_its_state(state_db, products):
    """The same request key after the offer closed answers that offer, not `request_key_used`. The consent hash already binds the address; a different consent is still refused."""
    alice, bob, carol = me(), me(), me()

    async def scenario(engine):
        source = await seed_source(engine, products, alice)
        ports = ports_for(engine, products, alice, bob, carol)
        first, view = await send(ports, alice, source.wid, to=email_of(bob), request_key='retry')
        await agent_copy.revoke_offer(ports, alice, first['offer_id'])
        again = await agent_copy.send_offer(ports, alice, source.wid, email=email_of(bob), request_key='retry', spec_hash=view['spec_hash'], sources_digest=view['sources_digest'], travel_digest=view['travel_digest'],
                                            consent_sha256=view['consent']['sha256'], language='en', rights_confirmed=True)
        assert again['offer_id'] == first['offer_id'] and again['state'] == 'revoked'
        other = await agent_copy.preview_offer(ports, alice, source.wid, email=email_of(carol))
        with pytest.raises(agent_copy.CopyRefused) as refused:
            await agent_copy.send_offer(ports, alice, source.wid, email=email_of(carol), request_key='retry', spec_hash=other['spec_hash'], sources_digest=other['sources_digest'], travel_digest=other['travel_digest'],
                                        consent_sha256=other['consent']['sha256'], language='en', rights_confirmed=True)
        assert refused.value.code == 'request_key_used'
    state_db.run(scenario)
