import { viewAs } from './view-as';
import { expect, test, type Page } from '@playwright/test';
import { PHONE, persian, shot } from './e2e-b-lib';
import { blueprint, host, review, tile, wid, type Answer } from './e2e-b-agent-host';
import { friendlyModel, friendlyModelsIn, modelChangeInWords } from '../src/components/modelName';
import type { Blueprint } from '../src/api/generated';

// M6 part B, second round (D5, D17, D19, D21): the review card that wakes up by itself, the host's own reason for a refused
// address, singular and plural, amounts in the right unit, models in words, names in order, no word cut in half, labels above their
// fields, and a phone header that leaves room for the work. The host is answered at the network edge.
const clean = (text: string) => text.replace(/[⁦-⁩]/g, '');
const design = `/workspaces/${wid}/agent/design`;
const reviewCard = (page: Page) => page.getByRole('region', { name: 'Review your agent', exact: true });

/** Words of the blueprint that sit on more than one line: a word cut in half by the layout. */
async function brokenWords(page: Page, selector: string): Promise<string[]> {
  return page.locator(selector).evaluate(root => {
    const broken: string[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? '';
      if (!node.parentElement || getComputedStyle(node.parentElement).display === 'none') continue;
      for (const match of text.matchAll(/[^\s⁦-⁩]+/g)) {
        const range = document.createRange();
        range.setStart(node, match.index!); range.setEnd(node, match.index! + match[0].length);
        const tops = new Set([...range.getClientRects()].filter(box => box.width > 0).map(box => Math.round(box.top / 4)));
        if (tops.size > 1) broken.push(match[0]);
      }
    }
    return broken;
  });
}

test('D5 the review card wakes up by itself when the self-test ends: Go live is enabled without a reload', async ({ page }, info) => {
  let finished = false;
  const waiting = { ...review, gates: null, can_approve: false, deliver: { clicked: false, event_id: null, available: false, reasons: ['Your click puts it live'] } };
  const done = { ...review, gates: { evaluation_id: 'e1', report_sha256: 'a'.repeat(64), phase: 'completed', gates: {}, failing: [], eligible: true,
    accepted_exceptions: [], passed: 42, of: 42 }, can_approve: true, deliver: { clicked: false, event_id: null, available: true, reasons: [] } };
  await host(page, { answer: path => path.endsWith('/designer/review') ? { json: finished ? done : waiting } : undefined });
  await page.goto(design);
  const card = page.getByRole('region', { name: 'Go live', exact: true });   // slice 3: the Go live card in the conversation
  await expect(card.getByRole('list', { name: 'Why it cannot go live yet' })).toContainText('Your click puts it live');
  // an untested version offers only the first self-test (it asks the designer); no Go live before a test report
  await expect(card.getByRole('button', { name: /go live$/i })).toHaveCount(0);
  await expect(card.getByRole('button')).toHaveText(['Test my agent first']);
  await shot(page, 'd5-review-waiting-en');
  finished = true;                                  // the host's test report arrives; nobody touches the page
  await expect(card.getByRole('button', { name: /go live$/i })).toBeEnabled({ timeout: 6000 });
  await expect(page.getByRole('region', { name: 'Test report' })).toContainText('of 42 test questions passed');
  await shot(page, 'd5-review-updated-en');
});

test('owner 2026-11-27: with Go live open while the test runs, the review still wakes up by itself when the test ends', async ({ page }) => {
  let finished = false;
  const open = { clicked: false, event_id: null, available: true, reasons: [] };
  const running = { ...review, gates: null, can_approve: false, deliver: open, test: { state: 'running', passed: null, of: null } };
  const done = { ...review, gates: { evaluation_id: 'e1', report_sha256: 'a'.repeat(64), phase: 'completed', gates: {}, failing: [], eligible: true,
    accepted_exceptions: [], passed: 42, of: 42 }, can_approve: false, deliver: open, test: { state: 'passed', passed: 42, of: 42 } };
  await host(page, { answer: path => path.endsWith('/designer/review') ? { json: finished ? done : running } : undefined });
  await page.goto(design);
  const card = page.getByRole('region', { name: 'Go live', exact: true });   // slice 3: the Go live card in the conversation
  await expect(card.getByText('It is being tested now. You can go live now or wait for the result.', { exact: false })).toBeVisible();
  await expect(card.getByRole('button', { name: /go live$/i })).toBeEnabled();
  finished = true;                                  // the host's test report arrives; nobody touches the page
  await expect(card).toContainText('42 of 42 test questions passed', { timeout: 6000 });
  await expect(page.getByRole('region', { name: 'Test report' })).toContainText('Every test question passed.');
});

test('D17 a label sits above its field with a gap (the document upload)', async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
  await persian(page);
  await host(page, { answer: path => path.endsWith('/designer/knowledge')
    ? { json: { workspace_id: wid, index: 'client-knowledge', available: true, jobs: [] } } : undefined });
  await page.goto(design);
  const card = page.getByRole('region', { name: 'Documents for your agent', exact: true });
  await expect(card.getByRole('heading', { name: 'سندها برای دستیار شما' })).toBeVisible();
  // D21a: the label is above its field with a gap (the document label wraps its input, so the text sits above it)
  const gaps = await card.evaluate(root => [...root.querySelectorAll('label')]
    .map(label => ({ label, field: label.querySelector('input') ?? (label.htmlFor ? document.getElementById(label.htmlFor) : null) }))
    .filter((entry): entry is { label: HTMLLabelElement; field: HTMLElement } => entry.field !== null)
    .map(({ label, field }) => {
      const input = field.getBoundingClientRect();
      const text = [...label.childNodes].find(node => node.nodeType === 3 && node.textContent?.trim())!;
      const range = document.createRange(); range.selectNodeContents(text);
      return input.top - range.getBoundingClientRect().bottom;
    }));
  expect(gaps.length).toBeGreaterThanOrEqual(1);
  for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(6);
});

test('D19a one change and one approval say so in the singular, more say so in the plural', async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
  let current: Blueprint = { ...blueprint, attention_count: 1 };
  await host(page, { answer: path => path.endsWith('/blueprint') ? { json: current } : undefined });
  await page.goto(design);
  await expect(page.getByText('1 approval or question needs your response in chat or Inbox.', { exact: true })).toBeVisible();
  await expect(page.getByText(/1 approvals/)).toHaveCount(0);
  current = { ...current, fingerprint: 'sha256:' + 'c'.repeat(64), tiles: current.tiles.map(item => item.key === 'model' ? { ...item, summary: 'A changed sentence' } : item) };
  await page.getByRole('button', { name: 'Refresh blueprint' }).click();
  const changes = page.getByRole('region', { name: 'Blueprint changes', exact: true });
  await expect(changes).toContainText('1 change');
  await expect(changes.getByText('1 changes')).toHaveCount(0);
  await expect(changes.getByText('1 change', { exact: true })).toBeVisible();
  current = { ...current, attention_count: 2, fingerprint: 'sha256:' + 'd'.repeat(64), tiles: current.tiles.map(item => item.key === 'actions' || item.key === 'guardrails'
    ? { ...item, summary: item.summary + ' again' } : item) };
  await page.getByRole('button', { name: 'Refresh blueprint' }).click();
  await expect(page.getByText('2 approvals or questions need your response in chat or Inbox.', { exact: true })).toBeVisible();
  await expect(changes.getByText('2 changes', { exact: true })).toBeVisible();
});

test('D19a Persian singular and plural use the same Persian words and Persian digits', async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
  await persian(page);
  await host(page, { answer: path => path.endsWith('/blueprint') ? { json: { ...blueprint, attention_count: 1 } } : undefined });
  await page.goto(design);
  await expect(page.getByText('۱ تأیید یا پرسش در گفتگو یا صندوق ورودی منتظر پاسخ شماست.', { exact: true })).toBeVisible();
});

test('D19b amounts from the host are micro-units, shown as money in the person\'s language', async ({ page }, info) => {
  const job = (over: Record<string, unknown>) => ({ job_id: 'a'.repeat(32), index_name: 'client-knowledge', run_id: 'run-2', state: 'complete', pages_read: 2,
    pages_skipped: [], chunks: 5, tokens: 100, cost: { amount: 1, currency: 'USD', usage_complete: true }, ...over });
  const jobs = [job({}), job({ job_id: 'b'.repeat(32), cost: { amount: 1_500_000, currency: 'USD', usage_complete: true } }),
    job({ job_id: 'c'.repeat(32), state: 'running', cost: { amount: null, currency: 'USD', usage_complete: false } })];
  await host(page, { advanced: true, answer: path => path.endsWith('/designer/knowledge') ? { json: { workspace_id: wid, index: 'client-knowledge', available: true, jobs } }   // U4: cost is an Advanced-view figure
    : undefined });
  await page.goto(design);
  const cards = page.getByRole('region', { name: 'Knowledge read so far', exact: true });
  await expect(cards.getByText('cost <$0.01', { exact: false })).toBeVisible();
  await expect(cards.getByText('cost $1.50', { exact: false })).toBeVisible();
  await expect(cards.getByText('cost not final', { exact: false })).toBeVisible();
  await expect(cards).not.toContainText('cost 1 USD');
  await expect(cards).not.toContainText('1500000');
  await shot(page, 'd19-ingest-cost-en');
});

test('D19b in Persian the same amounts are Persian money', async ({ page }) => {
  await persian(page);
  const jobs = [{ job_id: 'a'.repeat(32), index_name: 'client-knowledge', run_id: 'run-2', state: 'complete', pages_read: 2, pages_skipped: [], chunks: 5, tokens: 100,
    cost: { amount: 1, currency: 'USD', usage_complete: true } }];
  await host(page, { advanced: true, answer: path => path.endsWith('/designer/knowledge') ? { json: { workspace_id: wid, index: 'client-knowledge', available: true, jobs } } : undefined });
  await page.goto(design);
  const cards = page.getByRole('region', { name: 'Knowledge read so far', exact: true });
  const expected = `<${new Intl.NumberFormat('fa', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(0.01)}`;
  await expect(cards).toContainText(`هزینه ${expected}`);
  await expect(cards).toContainText('۲ صفحه');
});

test('D19c a model is named in words in both views, and the gateway never', async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
  const raw = 'anthropic:claude-opus-4-6';
  const model = (summary: string) => ({ ...blueprint, tiles: blueprint.tiles.map(item => item.key === 'model' ? tile('model', { state: 'verified', summary, explanation: 'Model roles come from the current compiled design.' }) : item),
    missing: [`Model: ${summary}`] });
  const answer = (path: string): Answer => path.endsWith('/blueprint') ? { json: model(`2 model roles · ${raw} · acme:gpt-x`) }
    : path.endsWith('/designer/review') ? { json: { ...review, evidence: [{ setting: 'Model', value: raw, kind: 'test', evidence: 'It answered the five questions' }] } } : undefined;
  await host(page, { answer });
  await page.goto(design);
  const tileText = page.getByLabel('Model tile');
  await expect(tileText).toContainText('2 model roles · Claude Opus 4.6 · gpt-x');
  await expect(tileText).not.toContainText('anthropic');
  await expect(page.getByLabel("What's missing")).toContainText('Model: 2 model roles · Claude Opus 4.6 · gpt-x');
  // the evidence table is the raw record, open in Advanced view
  await expect(reviewCard(page).getByRole('cell', { name: 'Claude Opus 4.6', exact: true })).toBeVisible();
  expect(await reviewCard(page).innerText()).not.toContain('anthropic');
  await shot(page, 'd19-model-words-en');
  // Persian: the same words inside the Persian sentence
  const fa = await page.context().newPage();
  await persian(fa);
  await viewAs(fa, 'advanced');
  await host(fa, { answer });
  await fa.goto(design);
  expect(clean(await fa.getByLabel('کاشی مدل').innerText())).toContain('۲ نقش مدل · Claude Opus 4.6 · gpt-x');
  await shot(fa, 'd19-model-words-fa');
  // Advanced names it in words too: the owner's rule is that the gateway's name is shown nowhere
  const advanced = await page.context().newPage();
  await advanced.addInitScript(() => localStorage.setItem('agentogami_studio_language', 'en'));   // the language setting is shared by the pages of one browser
  await host(advanced, { answer, advanced: true });
  await advanced.goto(design);
  await expect(advanced.getByLabel('Model tile')).toContainText('2 model roles · Claude Opus 4.6 · gpt-x');
  await expect(reviewCard(advanced).getByRole('cell', { name: 'Claude Opus 4.6', exact: true })).toBeVisible();
  expect(await advanced.locator('body').innerText()).not.toContain('anthropic');
  // The Checks tab prints the same tile as the record behind the blueprint (review of )
  await advanced.goto(`/workspaces/${wid}/agent/checks`);
  await expect(advanced.getByLabel('What each part rests on')).toContainText('2 model roles · Claude Opus 4.6 · gpt-x');
  expect(await advanced.locator('body').innerText()).not.toContain('anthropic');
});

test('D19c friendlyModel: prefix and path dropped, Claude names in words, anything else as it came', () => {
  const cases: Array<[string, string]> = [['anthropic:claude-opus-4-6', 'Claude Opus 4.6'], ['claude-sonnet-4-5-20250929', 'Claude Sonnet 4.5'],
    ['anthropic:claude-haiku-4-5', 'Claude Haiku 4.5'], ['claude-fable-5-5', 'Claude Fable 5.5'], ['claude-opus-5', 'Claude Opus 5'],
    ['anthropic:gpt-4o', 'gpt-4o'], ['gpt-4o', 'gpt-4o'], ['a:b/c/d-e', 'd-e'], ['https://x.example/a', 'https://x.example/a'],
    ['Reply style: short', 'Reply style: short'], ['Short answers', 'Short answers'], ['', '']];
  for (const [input, output] of cases) expect(friendlyModel(input), input).toBe(output);
  expect(friendlyModelsIn('2 model roles · anthropic:claude-opus-4-6 · acme:gpt-x')).toBe('2 model roles · Claude Opus 4.6 · gpt-x');
  expect(friendlyModelsIn('No design proposed yet.')).toBe('No design proposed yet.');
  expect(modelChangeInWords('main model: anthropic:claude-opus-4-6 -> none')).toBe('main model: Claude Opus 4.6 -> none');
  expect(modelChangeInWords('instructions edited: "say model: x.example:8080/path"')).toBe('instructions edited: "say model: x.example:8080/path"');
});

test('D19d the Knowledge tile\'s sources and the review card\'s sources are in name order', async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
  const sources = 'Reads 4 sources: zebra faq, Apple guide, mango list, 10 steps';
  await host(page, { answer: path => path.endsWith('/blueprint') ? { json: { ...blueprint, tiles: blueprint.tiles.map(item => item.key === 'knowledge' ? { ...item, summary: sources } : item),
      missing: [`Knowledge: ${sources}`] } }
    : path.endsWith('/designer/review') ? { json: { ...review, sources: ['beta page', 'Alpha page', 'gamma page'].map(key => ({ key, kind: 'knowledge', state: 'pending' })) } } : undefined });
  await page.goto(design);
  await expect(page.getByLabel('Knowledge tile').locator('> p')).toHaveText('Reads 4 sources: 10 steps, Apple guide, mango list, zebra faq');
  await expect(page.getByLabel("What's missing")).toContainText('Knowledge: Reads 4 sources: 10 steps, Apple guide, mango list, zebra faq');
  await expect(reviewCard(page).getByRole('list', { name: 'Sources you named' }).getByRole('listitem').locator('span').first()).toHaveText('Alpha page');
  const order = await reviewCard(page).getByRole('list', { name: 'Sources you named' }).getByRole('listitem').evaluateAll(items => items.map(item => item.querySelector('span')!.textContent));
  expect(order).toEqual(['Alpha page', 'beta page', 'gamma page']);
});

// 700 and 500 px are the widths where a squeezed flex item used to cut "Connections" and a digest in half.
for (const [language, width, height] of [['en', 1280, 900], ['en', 700, 900], ['en', 500, 900], ['en', 390, 844],
  ['fa', 1280, 900], ['fa', 700, 900], ['fa', 500, 900], ['fa', 390, 844]] as const) {
  test(`D19e no word of the blueprint is cut in half (${language}, ${width}px)`, async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
    await page.setViewportSize({ width, height });
    if (language === 'fa') await persian(page);
    const live = 'Your agent is live: Returns helper · Version 3.';
    await host(page, { answer: path => path.endsWith('/blueprint') ? { json: { ...blueprint, steps: blueprint.steps.map(step => step.key === 'live' ? { ...step, state: 'verified' as const, summary: live } : step),
      tiles: blueprint.tiles.map(item => item.key === 'knowledge' ? { ...item, summary: 'Reads Return policy page, Shipping and delivery times' } : item) } } : undefined });
    await page.goto(design);
    if (width <= 640) await page.locator('[role="tab"][aria-controls="designer-agent-pane"]').click();
    await expect(page.locator('.blueprint-stages')).toBeVisible();
    await shot(page, `d19-no-cut-words-${language}-${width}`);
    expect(await brokenWords(page, '.blueprint')).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}


// Design review v3: on a phone the Chat | Agent switch is a segmented track (a sunken, bordered rail); the chosen side is raised one surface
// step with the page's text colour: no check mark and no teal.
test('on a phone the Design view switch is a segmented track, with no check mark and no teal on the chosen side', async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
  await page.setViewportSize(PHONE);
  await host(page);
  await page.goto(design);
  const track = page.getByRole('tablist', { name: 'Design view', exact: true });
  await expect(track).toBeVisible();
  const look = await page.evaluate(() => {
    const probe = document.createElement('i'); document.body.append(probe);
    const token = (property: 'backgroundColor' | 'color', name: string) => { probe.style[property] = `var(${name})`; return getComputedStyle(probe)[property]; };
    const rail = document.querySelector('[role="tablist"][aria-label="Design view"]')!;
    const chosen = rail.querySelector('[aria-selected="true"]')!;
    const rest = rail.querySelector('[aria-selected="false"]')!;
    const style = getComputedStyle(rail), picked = getComputedStyle(chosen);
    const out = { railFill: style.backgroundColor === token('backgroundColor', '--bg-sunken'), border: style.borderTopWidth, padding: style.paddingTop,
      radius: style.borderTopLeftRadius === token('backgroundColor', '--bg-sunken') ? '' : style.borderTopLeftRadius,
      chosenFill: picked.backgroundColor === token('backgroundColor', '--surface-3'), chosenText: picked.color === token('color', '--foreground'),
      chosenBorder: picked.borderTopColor, check: getComputedStyle(chosen, '::before').content, restCheck: getComputedStyle(rest, '::before').content };
    probe.remove(); return out;
  });
  expect(look).toMatchObject({ railFill: true, border: '1px', padding: '2px', radius: '8px', chosenFill: true, chosenText: true });
  expect(['none', 'normal']).toContain(look.check);
  expect(['none', 'normal']).toContain(look.restCheck);
});

for (const language of ['en', 'fa'] as const) {
  test(`D21b on a phone the page header, tabs and breadcrumb leave room for the work (${language})`, async ({ page }) => {
  await viewAs(page, 'advanced');   // the right-hand panel and the blueprint are Advanced's since slice 3
    await page.setViewportSize(PHONE);
    if (language === 'fa') await persian(page);
    await host(page);
    await page.goto(design);
    const crumb = page.getByRole('navigation', { name: 'Breadcrumb', exact: true });
    await expect(crumb).toBeHidden();                                              // the page's own breadcrumb is dropped on a phone
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Returns helper');
    const tabs = page.getByRole('navigation', { name: 'Agent tabs', exact: true });
    const links = await tabs.getByRole('link').evaluateAll(nodes => nodes.map(node => { const box = node.getBoundingClientRect(); return { top: Math.round(box.top), height: box.height }; }));
    expect(new Set(links.map(link => link.top)).size, 'one row of tabs').toBe(1);
    const row = await tabs.locator('.agent-tabs').evaluate(node => ({ scrolls: node.scrollWidth > node.clientWidth, overflowX: getComputedStyle(node).overflowX, wrap: getComputedStyle(node).flexWrap }));
    // four tabs since Use your agent joined the row: in English they fit 390 px; the longer Persian words may scroll sideways, and the row never wraps
    expect({ overflowX: row.overflowX, wrap: row.wrap }).toEqual({ overflowX: 'auto', wrap: 'nowrap' });
    if (language === 'en') expect(row.scrolls, 'the English tabs fit 390 px').toBe(false);
    // the work starts above y=260
    const top = await page.locator('.blueprint-mobile-tabs').evaluate(node => node.getBoundingClientRect().top);
    expect(top).toBeLessThan(260);
    const content = await page.locator('.agent-page-content').evaluate(node => node.getBoundingClientRect().top);
    expect(content).toBeLessThan(260);
    await shot(page, `d21-phone-header-${language}`);
    // the last tab is brought into view when it is the current one, and the page itself does not scroll sideways
    await page.goto(`/workspaces/${wid}/agent/settings`);   // the last tab of the row
    await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible();
    // The row scrolls to the current tab smoothly, so wait for it to arrive instead of reading it mid-scroll.
    await expect.poll(() => tabs.locator('.agent-tabs').evaluate(node => {
      const box = node.getBoundingClientRect(), current = node.querySelector('[aria-current="page"]')!.getBoundingClientRect();
      return current.left >= box.left - 1 && current.right <= box.right + 1;
    })).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // on a desktop the breadcrumb is still there
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(crumb).toBeVisible();
  });
}
