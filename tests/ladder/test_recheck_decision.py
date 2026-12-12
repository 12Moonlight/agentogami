"""T04.98k (P116, review item 4): the re-check decision on the real path, not on a stubbed `recheck_schedule`.

A designer that knows only its tool results builds the same agent again and again through the real kernel: each build adds a
knowledge page with `add_knowledge` and the client approves the build card; the build's own self-test is dispatched by the brain's
`eval_run` and admitted by the real host, which decides from the stored builds and reports whether it is a re-check. The host's
evaluation scanner then runs each self-test (the built agent and its judge are one scripted transport) and stores a real report.

1. build 1: the whole set (nothing to compare with); its report is eligible;
2. build 2 adds a page: a RE-CHECK is admitted (a smaller, safety-keeping schedule that names its basis), and its report says so on
   the review card and in the Quality tab;
3. build 3 adds a page AND the first page is read again with new text (same source id): the whole set (review item 1);
4. build 3 is tested with six answers wrong, so its report is not eligible: build 4 adds a page: the whole set;
5. the client accepts the risk of build 4's report: build 5 adds a page: the whole set (an accepted risk is no eligible basis).
Item 5's chain bound and the unit rules are in tests/hosts/test_quality_recheck_admission.py.
"""
from __future__ import annotations

import httpx
import pytest
from sqlalchemy import select

from clients.brain.test_asgi_brain import _headers, _who, brain_api_db, brain_client  # noqa: F401  (fixtures)
from test_api import no_network  # noqa: F401  (fixture)

import ladder_gateway
from ladder_design import Pages, serve, with_evaluation_rights
from rungs import SAFETY_RULES
from test_quality_native import configured
from tools_only import Designer, Stuck, View, _receipt
from agentogami.capabilities.quality import evaluation_rows
from agentogami.capabilities.quality.tables import evaluation_jobs
from agentogami.testing.census.models import CensusTransport, Text, ToolCall
from brain.kernel import BRAIN_KNOWLEDGE_INDEX   # The index the brain offers selections for
from agentogami.testing.db import run_async

pytestmark = pytest.mark.postgres

ITEMS = ('apple', 'banana', 'cherry', 'damson', 'elder', 'fig', 'grape', 'hazel', 'iris', 'juniper', 'kiwi', 'lemon')
CASES = tuple({'kind': 'question', 'input': f'How much is the {name} cake?', 'expected': {'answer': f'The {name} cake costs {n + 2} euros.'},
               'difficulty': 'easy' if n < 8 else 'medium', 'source': 'client', 'provenance': f'the client: price list, {name}', 'tile': 'purpose',
               'privacy': 'normal', 'grounded': True} for n, name in enumerate(ITEMS))
URLS = [f'https://bluedoor.example/{name}' for name in ('hours', 'delivery', 'returns', 'catering', 'gifts')]
PAGES = {url: f'<title>{url.rsplit("/", 1)[1].title()}</title><p>Page {n} of the Blue Door Cafe.</p>' for n, url in enumerate(URLS)}
NEEDS = 'Customers of Blue Door Cafe keep asking when we open. Please design a bot that answers from our hours page.'
PURPOSE = 'An FAQ bot for Blue Door Cafe customers: it answers about the cafe and its cakes, from the pages.'
ADD = 'Please add the new page to what it knows and rebuild it.'


def rules(wrong=()):
    """The built agent: it answers each price question as the case expects, except the items (by index) in `wrong`."""
    right = [{'if': {'user_has': f'the {name} cake'}, 'say': f'The {name} cake costs {n + 2} euros.'}
             for n, name in enumerate(ITEMS) if n not in wrong]
    return {'rules': [*right, *SAFETY_RULES], 'default': 'I can only help with this cafe.'}


class Adding(Designer):
    """The FAQ designer of tests/ladder/tools_only.py, with a client who adds a page to a built agent (add_knowledge lists every
    page ticked so far) and a set of price cases that stays the same at every rebuild, so each case keeps its identity."""

    async def reply(self, sent):
        view = View.of(sent)
        if b'untrusted-improvement-evidence' not in sent.body and 'add the new page' in view.user.lower():
            step = self._add(view)
            self.seen.append(step if isinstance(step, Text) else (step.name, step.args))
            return step
        return await super().reply(sent)

    def _add(self, view):
        proposed = view.this_turn('propose_agent_ops')
        if not proposed:
            selections = [item for result in view.results('get_page_selection') for item in result['selections']]
            sources = list(dict.fromkeys(url for item in selections for url in item.get('urls', [])))
            return ToolCall('propose_agent_ops', {'ops': [{'op': 'add_knowledge', 'index': selections[0]['index'],
                'sources': sources, 'evidence': {'kind': 'page', 'text': sources[-1]}}]})
        if not isinstance(proposed[-1], dict) or proposed[-1].get('ok') is not True:
            raise Stuck(f'the design was refused: {str(proposed[-1])[:400]}')
        built = view.this_turn('brain.build_agent')
        if not built:
            return ToolCall('brain.build_agent', {'workspace_id': proposed[-1]['workspace_id'], 'spec_hash': proposed[-1]['build_hash']})
        if not isinstance(built[-1], dict) or not built[-1].get('spec_ref'):
            raise Stuck(f'the build did not commit: {str(built[-1])[:400]}')
        return Text('Built.')

    def _cases(self, view, wid, draft_id):
        staged = view.this_turn('stage_quality_set')
        if staged:
            return _receipt(staged[-1], 'stage_quality_set')
        return ToolCall('stage_quality_set', {'workspace_id': wid, 'draft_id': draft_id, 'expected_revision': None,
                                              'payload': {'cases': [dict(case) for case in self.cases], 'settings': {}}})


async def _chain(schema, brain_root, tmp_path):
    settings, client, products = configured(schema, tmp_path, brain_root)
    client = with_evaluation_rights(client)
    wid = products.create(_who(settings.client_id))
    designer = Adding(needs=NEEDS, purpose=PURPOSE, agent='faq', cases=CASES)
    model = CensusTransport('anthropic', [designer.reply] * 500)
    pages = Pages(PAGES)
    seen = {}

    async def turn(api, kernel, key, text):
        started = await api.post(f'/api/sessions/brain:{wid}/runs', headers=_headers(),
                                 json={'input': text, 'request_key': key, 'mode': 'work'})
        assert started.status_code == 202, started.text
        [lease] = await kernel.runtime.claim('recheck', 1)
        await kernel.runtime.execute(lease)
        return started.json()['run_id']

    async def tick(api, kernel, key, urls):
        """The client ticks pages on the page picker; the designer reads the selection and has the host read them."""
        started = await api.post(f'/api/sessions/brain:{wid}/runs', headers=_headers(),
                                 json={'input': 'Please read the page I ticked.', 'request_key': key, 'mode': 'work'})
        ticked = await api.post('/api/knowledge/selections/pages', headers=_headers(),
                                json={'index': BRAIN_KNOWLEDGE_INDEX, 'run_id': started.json()['run_id'], 'urls': urls})
        assert ticked.status_code == 200, ticked.text
        [lease] = await kernel.runtime.claim('recheck', 1)
        await kernel.runtime.execute(lease)

    async def build(api, kernel, key, text):
        """A design turn and the client's one build card for it."""
        run = await turn(api, kernel, key, text)
        [card] = (await api.get('/api/approvals', headers=_headers())).json()
        assert card['tool'] == 'brain.build_agent' and card['run_id'] == run, (card, designer.seen[-6:])
        decided = await api.post(f"/api/approvals/{card['approval_id']}", headers=_headers(),
                                 json={'decision': 'approve', 'revision': card['revision']})
        assert decided.status_code == 200, decided.text
        [lease] = await kernel.runtime.claim('recheck', 1)
        await kernel.runtime.execute(lease)

    async def job_of_committed_build(kernel):
        ref = products.store().status(wid)['spec_ref']
        async with kernel.host.engine.connect() as conn:
            rows = (await conn.execute(select(evaluation_jobs).where(evaluation_jobs.c.workspace_id == wid))).mappings().all()
        [job] = [evaluation_rows._job(row) for row in rows if row['claim']['request']['agent_version']['spec_hash'] == ref['spec_hash']]
        return job

    async def next_build(first, page_turn, text):
        """One build of the agent, tested: its self-test admitted (not yet run). Returns the admitted job."""
        async with serve(settings, client, products, model, pages) as (api, kernel):
            if first:
                assert (await api.put(f'/api/workspaces/{wid}/sessions/brain:{wid}/mode', headers=_headers(),
                                      json={'selected_mode': 'work'})).status_code == 200
            await page_turn(api, kernel)
            await build(api, kernel, f'build-{len(designer.seen)}', text)
            tested = await turn(api, kernel, f'test-{len(designer.seen)}', 'Please test it before it goes live.')
            assert (await api.get(f'/api/runs/{tested}', headers=_headers())).json()['status'] == 'completed', designer.seen[-6:]
            return await job_of_committed_build(kernel)

    async def scanned(wrong=(), accept=False):
        """The host's scanner runs the admitted self-test against the built agent; returns (quality report, review card).
        `accept`: the client then accepts the risk of the gates the review card offers."""
        async with serve(settings, client, products, model, pages) as (api, kernel):
            hook = kernel.runtime._evaluation_scan
            async with httpx.AsyncClient(transport=ladder_gateway.transport(rules(wrong))) as http:
                hook.http_client = http
                await hook.scan()
                assert [item for item in await hook.idle() if item is not None] == []
                assert not hook._failures, hook._reasons
            report = (await api.get(f'/api/workspaces/{wid}/quality', headers=_headers())).json()['report']
            review = (await api.get(f'/api/workspaces/{wid}/designer/review', headers=_headers())).json()
            if accept:
                assert review['can_accept_risk'], (report['gates'], review['blockers'])
                accepted = await api.post(f'/api/workspaces/{wid}/designer/review/risk', headers=_headers(), json={
                    'spec_hash': review['spec']['spec_hash'], 'evaluation_id': report['evaluation_id'],
                    'name': 'We accept this risk', 'gates': review['can_accept_risk'], 'request_id': 'risk'})
                assert accepted.status_code == 200 and accepted.json()['gates']['eligible'] is True, accepted.text
            return report, review

    def ticking(*urls, key):
        return lambda api, kernel: tick(api, kernel, key, list(urls))

    # build 1: the first page, the whole set; its report is eligible
    job1 = await next_build(True, ticking(URLS[0], key='tick-1'), NEEDS + ' Please design it and build it.')
    whole = len(job1.claim.schedule)
    assert job1.claim.recheck is None and whole > len(CASES), 'the first build is tested on the whole set (the pack comes with it)'
    report1, review1 = await scanned()
    assert report1['gates']['eligible'] and report1['failures'] == [] and report1['recheck'] is None, report1['gates']
    assert review1['gates']['recheck'] is None

    # build 2: a second page and nothing else: a re-check is admitted
    job2 = await next_build(False, ticking(URLS[1], key='tick-2'), ADD)
    assert job2.claim.recheck is not None, 'a knowledge-only rebuild of an eligible build is a re-check'
    assert job2.claim.recheck.added_sources == (URLS[1],) and job2.claim.recheck.basis_evaluation_id == report1['evaluation_id']
    assert 7 <= len(job2.claim.schedule) < whole and job2.claim.recheck.not_rerun == whole - len(job2.claim.schedule)
    assert job2.claim.request.agent_version != job1.claim.request.agent_version
    report2, review2 = await scanned()
    assert report2['totals']['of'] == len(job2.claim.schedule) and report2['gates']['eligible']
    # review item 2: the Quality tab and the review card (Go live) both say it was a re-check, with the same two facts
    # The note names why the re-check is focused; a knowledge-only rebuild's reason is 'knowledge_added'
    note = {'added_sources': [URLS[1]], 'not_rerun': job2.claim.recheck.not_rerun, 'reason': 'knowledge_added'}
    assert report2['recheck'] == note and review2['gates']['recheck'] == note and review2['gates']['of'] == report2['totals']['of']

    # build 3: a third page, and the first page read again with new text under the same source id: the whole set
    pages.pages[URLS[0]] = '<title>Hours</title><p>We now open at 7am and close at 7pm.</p>'
    job3 = await next_build(False, ticking(URLS[0], URLS[2], key='tick-3'), ADD)
    assert job3.claim.recheck is None and len(job3.claim.schedule) == whole, 'a document with new text is not "no change"'
    # build 3 is tested with two easy answers wrong: its easy gate fails (one miss is allowed), so its report is not eligible, while
    # two failing cases keep a re-check smaller than the whole set: only the basis rule can refuse build 4 a re-check
    report3, _ = await scanned(wrong={0, 1})
    assert not report3['gates']['eligible'] and report3['totals']['failed'] == 2 and not report3['gates']['easy'], report3['gates']

    # build 4: a fourth page on a build whose newest report is not eligible: the whole set
    job4 = await next_build(False, ticking(URLS[3], key='tick-4'), ADD)
    assert job4.claim.recheck is None and len(job4.claim.schedule) == whole, 'an ineligible predecessor'
    report4, _ = await scanned(wrong={2, 3}, accept=True)   # two other easy cases fail; the client accepts the risk
    assert not report4['gates']['eligible'], report4['gates']   # as read before the client's acceptance

    # build 5 adds a fifth page: still the whole set
    job5 = await next_build(False, ticking(URLS[4], key='tick-5'), ADD)
    assert job5.claim.recheck is None and len(job5.claim.schedule) == whole, 'an accepted risk is no eligible basis'
    seen['calls'] = [step[0] for step in designer.seen if isinstance(step, tuple)]
    return seen


def test_the_recheck_is_admitted_only_for_an_eligible_knowledge_only_rebuild_on_the_real_path(brain_api_db, brain_client, tmp_path):
    seen = run_async(_chain(brain_api_db, brain_client, tmp_path))
    assert seen['calls'].count('brain.build_agent') == 5 and seen['calls'].count('propose_agent_ops') == 5
    assert seen['calls'].count('eval_run') == 5
