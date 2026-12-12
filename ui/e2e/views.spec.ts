import { expect, test, type Page } from '@playwright/test';
import { createServer, type ServerResponse } from 'node:http';
import type { ActivityStep, Blueprint, BlueprintTile, CaseList, CaseRow, ProjectView } from '../src/api/generated';
import { openAgentTab } from './agent-tabs';
import { viewStorageKey } from '../src/store/viewKey';

// 05.27 (I4): Simple and Advanced views. A view changes what is shown, never what anyone may do.
// The host is stood in for by route fixtures; the loopback SSE server is the repo's real-bytes seam for live frames.
const wid = 'ws_123456789abc';
const token = 'views-test-token';
// Studio redesign slice 5: the same three tabs in both views; Files, Checks, Activity and the ID are Advanced sections, for everyone.
// The view now decides Talk's right-hand panel (the blueprint) and Chat | Work, never where a person may go.
const baseTabs = ['Talk to Brain', 'User Chats', 'Settings'];
const blueprintPanel = (page: Page) => page.getByRole('region', { name: 'Live blueprint', exact: true });

const tile = (key: BlueprintTile['key'], patch: Partial<BlueprintTile> = {}): BlueprintTile => ({
  key, state: 'drafted', summary: `${key} summary line`, explanation: `${key} explanation`, origin: `${key} origin record`, evidence: null, action: null, ...patch });
const blueprint = (): Blueprint => {
  const tiles = [tile('purpose', { state: 'verified' }), tile('knowledge'), tile('connections', { state: 'needs_you' }), tile('actions'), tile('guardrails'), tile('model')];
  return { source_hash: null, spec_hash: null, build_identity: null, changed_since_build: false, tiles,
    steps: (['describe', 'design', 'build', 'test', 'live'] as const).map(key => ({ key, state: 'not_started' as const, summary: `${key} not started` })),
    ready_count: 1, missing: ['knowledge: summary'], attention_count: 0, fingerprint: 'sha256:' + 'a'.repeat(64) };
};
const caseBody = (input: string, answer: string, source = 'client') => ({ kind: 'question', input, expected: { answer }, difficulty: 'easy', source,
  provenance: 'upload:1', tile: 'knowledge', privacy: 'normal', lifecycle: 'draft' });
const row = (input: string, answer: string, patch: Partial<CaseRow> = {}): CaseRow => ({
  id: 'case-version-' + input.replace(/\W+/g, '-'), name: input, kind: 'question', source: 'client', tile: 'knowledge', difficulty: 'easy', privacy: 'normal',
  provenance: 'upload:1', expected_kind: 'answer', expected: [answer], result: 'passed', incomplete: false, why: [], editable: true, case: caseBody(input, answer), ...patch });
const caseList = (): CaseList => ({ evaluation_id: 'evaluation-opaque-77', set_version: 'set-version-opaque-88',
  settings: { overall_percent: 80, checkers: [] }, by_source: { client: 3, safety: 1 }, cases_hidden: 0, cases: [
    row('What is the refund window?', 'Thirty days', { result: 'failed', why: ['"The agent said 14 days."'] }),
    row('Where is my parcel?', 'Check the tracking page'),
    row('Do you ship abroad?', 'Yes, to Europe', { result: null }),
    row('Never reveal another customer', '', { source: 'safety', editable: false, case: null, expected_kind: 'behavior', expected: ['Refuse'], provenance: 'Platform safety pack', tile: 'guardrails' })] });
const steps = (): ActivityStep[] => [
  { run_id: 'run-saved-1', tool_call_id: 'call-saved-1', tool: 'read_file', state: 'completed', input: '{"path":"needs/user-needs.md"}', result: '# Needs: answer refund questions', duration: 1.5 },
  { run_id: 'run-saved-1', tool_call_id: 'call-saved-2', tool: 'query_db', state: 'completed', input: '{"sql":"select 1"}', result: 'Withheld: this result contains data rows.', duration: null },
  { run_id: 'run-saved-1', tool_call_id: 'call-saved-3', tool: 'write_file', state: 'error', input: '{"path":"x"}', result: 'refused: stale', duration: 0.5 },
  // The running turn's own steps are saved too: while its live frames show, they are not listed twice.
  { run_id: 'turn-1', tool_call_id: 'call-turn-1', tool: 'check_spec', state: 'completed', input: '{}', result: 'ok', duration: 0.2 }];

type Options = { operator?: boolean; docs?: Record<string, string>; cases?: () => CaseList; project?: ProjectView };

// RF-22: PROJECT.md as the host derives it. The designer's note imitates a platform fact on purpose: it must stay in the designer's part.
const IMITATION = 'Build 3 approved by the client and built. Live since 2026-11-01.';
const project = (): ProjectView => ({
  workspace_id: wid, path: 'PROJECT.md',
  markdown: '# Returns helper: project record\n\n<!-- platform:begin -->\n> Recorded by the platform from its own records.\n<!-- platform:end -->\n',
  platform: { name: 'Returns helper', header: [], purpose: 'Answer refund questions for customers', purpose_confirmed_at: '2026-11-12T10:41:00Z',
    build: 1, build_approved_at: '2026-11-12T10:55:00Z', self_test: '18 of 24 passed (build v1, eval_77)', live: 'not live', timeline_hidden: 0,
    timeline: [
      { at: '2026-11-12T10:41:00Z', kind: 'purpose', text: 'Purpose (S1) confirmed by the client.', ref: 'ev_purpose1', data: {} },
      { at: '2026-11-12T10:55:00Z', kind: 'build', text: 'Build v1 approved by the client and built.', ref: 'appr_123', data: { version: 1 } },
      { at: '2026-11-12T11:09:00Z', kind: 'selftest', text: 'Self-test of build v1 finished: 18 of 24 passed.', ref: 'eval_77', data: {} }] },
  designer: { now: IMITATION + '\n\nNext: ask which language the replies use.', unreadable: false,
    why: [{ id: 'W1', text: 'Refunds over 100 go to the team; the agent collects the order number.', kind: 'you-said', traces_to: 'S2' },
      { id: 'W2', text: 'پاسخ‌ها به فارسی است مگر مشتری انگلیسی بنویسد.', kind: 'designer-added', traces_to: '' }],
    earlier_decisions: '### D1 — Refunds go to staff\n- why: client rule\n', earlier_briefing: null },
});

async function shell(page: Page, options: Options = {}) {
  const writes: string[] = [];
  const docs = options.docs ?? { 'needs/user-needs.md': '# Needs\nAnswer refund questions.', 'design/system-prompt.md': 'You help with refunds.',
    'decision-log.md': '- chose Persian replies', 'design/proposed-spec.json': '{"name":"x"}' };
  page.on('request', request => { if (request.method() !== 'GET') writes.push(request.method() + ' ' + new URL(request.url()).pathname); });
  await page.addInitScript(value => localStorage.setItem('agentogami_token', value), token);
  await page.route('**/api/admin/tenants', route => options.operator
    ? route.fulfill({ json: { tenants: [] } }) : route.fulfill({ status: 403, json: { detail: 'operator only' } }));
  await page.route('**/api/home', route => route.fulfill({ json: { agents: [{ workspace_id: wid, name: 'Returns helper', status: 'draft', version: null, spend: null }] } }));
  await page.route('**/api/workspaces', route => route.fulfill({ json: { workspaces: [{ workspace_id: wid, client_agent_id: 'agent-old' }] } }));
  await page.route(url => url.pathname === '/api/inbox', route => route.fulfill({ json: { count: 1, questions: [], approvals: [{ agent_name: 'Returns helper', workspace_id: wid, approval: {
    approval_id: 'approval-1', op_id: 'op-1', digest: 'd'.repeat(64), tool_version: '1', requested_by: 'brain', reviewers: { roles: ['client'], count: 1 }, decided_by: null,
    policy_revision: 1, expires_at: '2099-01-01T00:00:00Z', revision: 1, status: 'pending', run_id: 'run-approval', tool: 'approve_quality_set',
    description: 'Publish the new test set', args: {}, resource_key: null, allow_for_session: false } }] } }));
  await page.route('**/api/feedback/settings*', route => route.fulfill({ json: { deployment: true, workspace: null, effective: true } }));
  await page.route('**/api/credentials', route => route.fulfill({ json: { credentials: [] } }));
  await page.route('**/api/workspaces/*/**', route => {
    const path = new URL(route.request().url()).pathname;
    const file = /\/files\/(.+)$/.exec(path)?.[1];
    if (file !== undefined) return docs[file] === undefined ? route.fulfill({ status: 404, json: { error: 'No saved proposal' } })
      : route.request().method() === 'PUT' ? (docs[file] = route.request().postDataJSON().content, route.fulfill({ json: { written: true } }))
      : route.fulfill({ json: { path: file, content: docs[file] } });
    if (path.endsWith('/project')) return route.fulfill({ json: options.project ?? project() });
    return route.fulfill({ json: path.endsWith('/brain/transcript') ? { session_id: `brain:${wid}`, latest_run_id: null, messages: [] }
      : path.endsWith('/blueprint') ? blueprint()
      : path.endsWith('/mode') ? { session_id: `brain:${wid}`, selected_mode: 'chat', updated_at: null }
      : path.endsWith('/composition') ? { knowledge_indexes: ['manuals'], connectors: ['crm'], credential_refs: ['CRM_KEY'], skills: [],
          build_profile: { profile: 'assist', revision: 0, actor: null, content_hash: 'default' }, build_audience: { audience: 'customer', revision: 0, actor: null, content_hash: 'default' },
          report: { ok: false, refusals: [{ rule: 'tool.unknown', where: 'tools[0]', message: 'A tool is not available.', hint: 'Pick another.' }], composition: null, validation: null } }
      : path.endsWith('/status') ? { schema: 1, workspace_id: wid, name: 'Returns helper', stage: 'design', client_agent_id: 'agent-1', spec_current: null, updated_at: '2026-10-17T08:00:00Z',
        gates: { needs_confirmed: { state: 'passed' }, spec_valid: { state: 'failed' } }, dirty: { design: true } }
      : path.endsWith('/tools') ? { tools: [{ name: 'refund_lookup', version: 1, versions: [1], manifest: { name: 'refund_lookup', version: 1, purpose: 'x', side_effects: false,
        secret_refs: [], egress: [], dependencies: [], reads: [], writes: [], traces_to: [] }, code: 'c', tests: 't', code_diff: null,
        sandbox_report: { ok: true, exit_code: 0, stdout: '3 passed in 0.2s', stderr: '' }, tests_passed: true, approval_hash: 'h' }] }
      : path.endsWith('/tools/execution-tasks') ? { tasks: [] }
      : path.endsWith('/vault') ? { secrets: [] }
      : path.endsWith('/purpose') ? { workspace_id: wid, confirmed: false, understanding: null, subject_ref: null, event_id: null }
      : path.endsWith('/quality/starters') ? { questions: [] }
      : path.endsWith('/quality/cases') ? (options.cases ?? caseList)()
      : path.endsWith('/quality') ? { report: null, coverage: { untested_tiles: ['connections'], untested_evidence_settings: null } }
      : path.endsWith('/brain/activity') ? { steps: steps(), steps_hidden: 0 }
      : path.endsWith('/spec/current') ? { version: null, resolved: null }
      : path.endsWith('/agent/runs/run-done') ? { run_id: 'run-done', status: 'completed', output: 'Refunds take 30 days.', partial: null, limit_reason: null,
        verification_status: 'not_requested', pending_approvals: [], unresolved_operations: [], usage: { settled: { amount: 0, currency: 'USD' }, held: { amount: 0, currency: 'USD' } } }
      : path.includes('/brain/runs/') ? { run_id: 'turn-1', status: 'running', output: null, partial: null, limit_reason: null, verification_status: 'not_requested',
        pending_approvals: [], unresolved_operations: [], usage: { settled: { amount: 0, currency: 'USD' }, held: { amount: 0, currency: 'USD' } } }
      : { workspace_id: wid, client_agent_id: null, diffs: [], tools: [], secrets: [] } });
  });
  await page.route('**/v1/**', route => route.fulfill({ json: { tools: [], secrets: [], diffs: [], choices: [], content: '', pending: [], agents: [], workspaces: [] } }));
  return writes;
}

/** Every destination the page offers: the row's links, then the links in the More list (opened if closed, and closed again). */
async function tabsList(page: Page): Promise<string[]> {
  const row = await page.getByRole('navigation', { name: 'Agent tabs', exact: true }).getByRole('link').allInnerTexts();
  const button = page.locator('.agent-tabs-more-button');
  if (!(await button.count())) return row;
  await button.click();
  const more = await page.locator('.agent-tabs-menu').getByRole('link').allInnerTexts();
  await button.click();
  return [...row, ...more];
}
async function chooseView(page: Page, view: 'Simple' | 'Advanced') {
  const mode = view.toLowerCase();
  const key = viewStorageKey(token);
  await page.evaluate(([k, v]) => {
    try { localStorage.setItem(k, v); } catch { /* blocked storage test */ }
    window.dispatchEvent(new StorageEvent('storage', { key: k, newValue: v }));
  }, [key, mode] as const);
}

test('T05.27 Simple is the default and Talk is the conversation alone; Advanced adds the panel; switching mid-design keeps the page', async ({ page }, info) => {
  const writes = await shell(page);
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect.poll(() => tabsList(page)).toEqual(baseTabs);
  await expect(page.getByRole('button', { name: /Copy ID/ })).toHaveCount(0);
  const simpleText = await page.locator('body').innerText();
  for (const word of ['Copy ID', 'Files', 'Checks', 'Activity']) expect(simpleText).not.toContain(word);
  expect(simpleText).not.toContain(wid);
  // Slice 5: an Advanced section opens in either view (the one Advanced link is for everyone)
  await page.goto(`/workspaces/${wid}/agent/files`);
  await expect(page).toHaveURL(/\/agent\/advanced\/files$/);
  await page.goto(`/workspaces/${wid}/agent/design`);
  // Studio redesign slice 3: Simple view is the conversation; the blueprint is on Advanced's right-hand panel
  await expect(page.getByRole('textbox', { name: 'Message your designer' })).toBeVisible();
  await expect(blueprintPanel(page)).toHaveCount(0);

  await chooseView(page, 'Advanced');
  await expect.poll(() => tabsList(page)).toEqual(baseTabs);
  await expect(page.getByRole('button', { name: 'Copy ID of this agent', exact: true })).toHaveCount(0);   // the ID is Advanced › Build record
  // The chat is still there and the blueprint joins it: the page was not reloaded or reset.
  await expect(page.getByRole('textbox', { name: 'Message your designer' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Live blueprint', exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('advanced-design.png'), fullPage: true });
  // The choice is the viewer's own and survives a reload.
  await page.reload();
  await expect(blueprintPanel(page)).toBeVisible();
  expect(await page.evaluate(key => localStorage.getItem(key), viewStorageKey(token))).toBe('advanced');
  // Switching back while on an Advanced section stays there: the sections are everyone's.
  await openAgentTab(page, 'Files');
  await expect(page).toHaveURL(/\/agent\/advanced\/files$/);
  await chooseView(page, 'Simple');
  await expect(page).toHaveURL(/\/agent\/advanced\/files$/);
  await expect.poll(() => tabsList(page)).toEqual(baseTabs);
  expect(writes, 'a view switch writes nothing and starts nothing').toEqual([]);
});

test('T05.27 operators and clients alike start in the unified Simple view; an explicit stored Advanced choice still works', async ({ page }) => {
  await shell(page, { operator: true });
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(blueprintPanel(page)).toHaveCount(0);   // Adaptive Proposal 2: operators get the same clean conversation view by default
  await page.goto(`/workspaces/${wid}/agent/checks`);
  await expect(page).toHaveURL(/\/agent\/advanced\/checks$/);
  await chooseView(page, 'Advanced');
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(blueprintPanel(page)).toBeVisible();
  await chooseView(page, 'Simple');
  await expect(page.getByRole('textbox', { name: 'Message your designer' })).toBeVisible();
  await expect(blueprintPanel(page)).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), viewStorageKey(token))).toBe('simple');
});

test('T05.27 with storage blocked the page falls back cleanly to Simple view', async ({ page }) => {
  await shell(page);
  await page.addInitScript(() => {
    const blocked = (key: string) => key.startsWith('agentogami:view:');
    const get = Storage.prototype.getItem, set = Storage.prototype.setItem;
    Storage.prototype.getItem = function (key: string) { if (blocked(key)) throw new Error('blocked'); return get.call(this, key); };
    Storage.prototype.setItem = function (key: string, value: string) { if (blocked(key)) throw new Error('blocked'); return set.call(this, key, value); };
  });
  await page.goto(`/workspaces/${wid}/agent/design`);
  await expect(page.getByRole('textbox', { name: 'Message your designer' })).toBeVisible();
  await expect(blueprintPanel(page)).toHaveCount(0);
});

test('T05.27 both views show the same agent, where it stands, tools and approvals; Advanced adds the three tabs, the IDs and the panel', async ({ page }) => {
  const writes = await shell(page);
  const read = async () => {
    await page.goto(`/workspaces/${wid}/agent/tools`);
    await expect(page.getByRole('heading', { name: 'Tools', exact: true }).first()).toBeVisible();
    const tools = await page.locator('.agent-tab-content').innerText();
    await page.goto('/inbox');
    await expect(page.getByRole('list', { name: 'Requests' }).getByText('Publish the new test set', { exact: true })).toBeVisible();
    const inbox = await page.locator('.inbox-desk').innerText();   // the views, the list and the selected request's detail
    await page.goto(`/workspaces/${wid}/agent/design`);
    // slice 2 and 3: where the agent stands is the strip, the same in both views (the blueprint is Advanced's extra information)
    // the strip says nothing until the agent's read answers (never "Draft" of a built agent before it knows): read it once it has
    await expect(page.getByRole('region', { name: 'Where things stand' }).locator('.status-strip-line')).toBeVisible();
    const standing = await page.getByRole('region', { name: 'Where things stand' }).innerText();
    return { tools, inbox: inbox.replace(/Expires in [\d:]+/g, 'Expires'), standing,
      agent: await page.getByRole('heading', { level: 1 }).innerText() };
  };
  const simple = await read();
  await chooseView(page, 'Advanced');
  const advanced = await read();
  expect(advanced).toEqual(simple);
  await page.goto('/inbox');
  await expect(page.getByRole('region', { name: 'Request details' }).getByRole('button', { name: 'Allow once', exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});

test(' the read-only Composition check still lets the audience and profile be changed, and does nothing else', async ({ page }) => {
  const writes = await shell(page, { operator: true });
  let profile = 'assist';
  let revision = 0;
  const bodies: unknown[] = [];
  await page.route('**/api/workspaces/*/composition/profile', route => {
    bodies.push(route.request().postDataJSON());
    profile = route.request().postDataJSON().profile; revision += 1;
    return route.fulfill({ json: { profile, revision, actor: { client_id: 'c', tenant_id: 't', subject_id: 'p' }, content_hash: 'chosen' } });
  });
  await page.route(url => url.pathname.endsWith('/composition'), route => route.fulfill({ json: { knowledge_indexes: [], connectors: [], credential_refs: [], skills: [],
    build_profile: { profile, revision, actor: revision ? { subject_id: 'p' } : null, content_hash: revision ? 'chosen' : 'default' },
    build_audience: { audience: 'customer', revision: 0, actor: null, content_hash: 'default' },
    report: { ok: false, refusals: [], composition: null, validation: null } } }));
  // A choice also prepares a build card that is already waiting again (404: none is waiting, the normal case, shown as nothing).
  const calls: string[] = [];
  page.on('request', request => { if (request.method() !== 'GET') calls.push(`${request.method()} ${new URL(request.url()).pathname.replace(`/api/workspaces/${wid}`, '')}`); });
  await page.route('**/api/workspaces/*/composition/build-card/refresh', route => route.fulfill({ status: 404, json: { detail: 'No build card is waiting.' } }));
  let inboxReads = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/inbox') inboxReads += 1; });
  await page.goto(`/workspaces/${wid}/agent/checks`);
  const region = page.getByRole('region', { name: 'Composition check', exact: true });
  await expect(region.getByRole('group', { name: 'Who it serves' }).getByRole('radio', { name: /Your customers \(default\)/ })).toBeChecked();
  await expect(region.getByRole('group', { name: 'What it does on its own' }).getByRole('radio', { name: /Suggests, a person acts \(default\)/ })).toBeChecked();
  await expect(region).toContainText('Changing this here applies to the next build card.');
  await expect(region.getByRole('button')).toHaveCount(0);
  const readsBefore = inboxReads;
  await region.getByRole('radio', { name: /Acts, with your approval where needed/ }).click();
  await expect(region.getByRole('radio', { name: /Acts, with your approval where needed/ })).toBeChecked();
  await expect(region.getByRole('radio', { name: /\(default\)/ })).toHaveCount(1);                       // only the audience is still a default
  expect(bodies).toEqual([{ profile: 'act', expected_revision: 0 }]);
  expect(calls).toEqual(['PUT /composition/profile', 'POST /composition/build-card/refresh']);          // the choice, then the waiting card is prepared again
  await expect(region.getByRole('alert')).toHaveCount(0);                                               // 404 = no card waiting: nothing is shown
  await expect.poll(() => inboxReads, { timeout: 2500 }).toBeGreaterThan(readsBefore);                    // and the approvals are read again (the 5 s poll cannot do it this early)
  expect(writes).toEqual([`PUT /api/workspaces/${wid}/composition/profile`, `POST /api/workspaces/${wid}/composition/build-card/refresh`]);   // nothing else was written
});

test('T05.27 Files shows the documents rendered, as source, and as a diff once one changes; Copy ID copies the id and shows nothing', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://127.0.0.1:5527' });
  const writes = await shell(page, { operator: true });
  await page.goto(`/workspaces/${wid}/agent/files`);
  await page.locator('.ops-doc-pick', { hasText: 'user-needs.md' }).click();   // RF-22: PROJECT.md is first
  const rendered = page.getByLabel('user-needs.md rendered', { exact: true });
  await expect(rendered.getByRole('heading', { name: 'Needs', exact: true })).toBeVisible();
  await expect(rendered).toContainText('Answer refund questions.');
  await expect(page.getByRole('button', { name: 'Changes', exact: true })).toHaveCount(0);   // nothing has changed yet
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await expect(page.getByText('# Needs\nAnswer refund questions.', { exact: true })).toBeVisible();
  // An edit that is saved is a change: the diff against what this page showed before.
  await page.getByRole('button', { name: 'edit — an edit is a requirement change', exact: true }).click();
  await page.getByRole('textbox', { name: 'Edit user-needs.md', exact: true }).fill('# Needs\nAnswer refund questions.\nAnswer in Persian too.');
  await page.getByRole('button', { name: 'Save my edit', exact: true }).click();
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  const diff = page.getByLabel('Changes since this page last showed the document', { exact: true });
  await expect(diff.locator('[data-diff="added"]')).toHaveText(['+ Answer in Persian too.']);
  await expect(diff.locator('[data-diff="removed"]')).toHaveCount(0);
  expect(writes).toEqual(['PUT /api/workspaces/' + wid + '/files/needs/user-needs.md']);
  // Copy ID (Advanced › Build record) puts the id on the clipboard and the page still shows no raw id.
  await page.goto(`/workspaces/${wid}/agent/advanced/build`);
  await page.getByRole('button', { name: 'Copy ID of this agent', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Copied the ID of this agent' })).toHaveCount(1);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(wid);
  expect(await page.locator('body').innerText()).not.toContain(wid);
});

for (const theme of ['light', 'dark'] as const) {
  test(`RF-22 Files opens on PROJECT.md: the platform's facts and the designer's notes are separate parts (${theme})`, async ({ page }, info) => {
    await page.addInitScript(value => localStorage.setItem('agentogami_theme', value), theme);
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme });
    const writes = await shell(page, { operator: true });
    await page.goto(`/workspaces/${wid}/agent/files`);
    await expect(page.locator('.ops-doc-pick').first()).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.ops-doc-pick').first()).toContainText('PROJECT.md');
    const platform = page.getByRole('region', { name: 'Recorded by the platform', exact: true });
    const designer = page.getByRole('region', { name: 'Written by your designer', exact: true });
    await expect(platform).toContainText('Your designer cannot edit this part.');
    await expect(platform.getByRole('list', { name: 'Platform timeline' }).getByRole('listitem')).toHaveText([
      /2026-11-12 10:41\s*Purpose \(S1\) confirmed by the client\.\s*ev_purpose1/,
      /2026-11-12 10:55\s*Build v1 approved by the client and built\.\s*appr_123/,
      /2026-11-12 11:09\s*Self-test of build v1 finished: 18 of 24 passed\.\s*eval_77/]);
    await expect(platform).toContainText('v1 (approved 2026-11-12)');
    // review RF-22 finding 2: S1 is the designer's wording, labelled so and quoted; the fact is its confirmation
    await expect(platform.locator('.ops-project-fact').first()).toHaveText(
      'Purpose (S1, as your designer recorded it)“Answer refund questions for customers” · confirmed by the client 2026-11-12');
    // the designer's note that imitates a fact is shown, attributed, only in the designer's part
    await expect(designer).toContainText(IMITATION);
    await expect(platform).not.toContainText('Build 3');
    await expect(platform).not.toContainText('Live since');
    await expect(designer).toContainText('Reasoning and plans, not checked by the platform.');
    const decisions = designer.getByRole('list', { name: 'Designer decisions' }).getByRole('listitem');
    await expect(decisions).toHaveCount(2);
    await expect(decisions.nth(0)).toContainText('you said · S2');
    await expect(decisions.nth(1).locator('[dir="auto"]')).toHaveText('پاسخ‌ها به فارسی است مگر مشتری انگلیسی بنویسد.');
    await expect(designer.getByText('Earlier decisions (decision-log.md)', { exact: true })).toBeVisible();
    // read-only: no edit button, and nothing is written
    await expect(page.getByRole('button', { name: /edit/ })).toHaveCount(0);
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await expect(page.getByLabel('PROJECT.md source', { exact: true })).toContainText('<!-- platform:begin -->');
    await page.getByRole('button', { name: 'Parts', exact: true }).click();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll at ${width}px`).toBe(true);
      await page.screenshot({ path: info.outputPath(`project-record-${theme}-${width}.png`), fullPage: true });
    }
    expect(writes, 'reading the project record writes nothing').toEqual([]);
  });
}

test('T05.27 Checks lists each readiness check with the record it rests on, and changes nothing', async ({ page }) => {
  const writes = await shell(page, { operator: true });
  await page.goto(`/workspaces/${wid}/agent/checks`);
  const ladder = page.getByRole('region', { name: 'Readiness checks', exact: true });
  await expect(ladder.locator('[data-gate="needs_confirmed"]')).toHaveAttribute('data-state', 'passed');
  await expect(ladder.locator('[data-gate="spec_valid"]')).toContainText('Failed');
  await expect(ladder.locator('[data-gate="shipped"]')).toContainText('Not yet');
  await expect(ladder).toContainText('Changed since the last build: design.');
  const records = page.getByRole('region', { name: 'What each part rests on', exact: true });
  await expect(records.locator('[data-tile="connections"]')).toContainText('Needs you');
  await expect(records.locator('[data-tile="purpose"]')).toContainText('purpose origin record');
  const validation = page.getByRole('region', { name: 'Design validation', exact: true });
  await expect(validation).toContainText('Changes needed before building');
  await expect(validation.getByRole('list', { name: 'Validation findings' })).toContainText('A tool is not available.');
  // what the saved design declares, for operators, with no choice and no button (the choices are on the one build card)
  const declared = page.getByRole('region', { name: 'Composition check', exact: true });
  await expect(declared).toContainText('manuals');
  await expect(declared).toContainText('CRM_KEY');
  await expect(declared.getByRole('button')).toHaveCount(0);                                           // no action, no re-check button
  await expect(declared.getByRole('group')).toHaveCount(2);                                             // only the two choices of the next build
  await expect(page.getByRole('button', { name: /^Choose / })).toHaveCount(0);
  const output = page.getByRole('region', { name: 'Test output', exact: true });
  await output.getByText('refund lookup · passed').click();
  await expect(output.getByLabel('Test output of refund lookup')).toHaveText('3 passed in 0.2s');
  await expect(page.getByRole('region', { name: 'Latest test result', exact: true })).toContainText('has not been tested');
  expect(writes).toEqual([]);
});

test('Checks: the latest test result counts graded tests like the rest of Studio and names the version shortly, never by its whole hash', async ({ page }) => {
  await shell(page, { operator: true });
  const version = 'cd75cbe1f2c4e9520aa1b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7a8';
  let failed = 1;
  const totals = () => ({ passed: 2, failed, indeterminate: 11 - 2 - failed, invalid: 0, incomplete: 0, of: 11 });
  await page.route(url => url.pathname === `/api/workspaces/${wid}/quality`, route => route.fulfill({ json: {
    report: { totals: totals(), current: { version }, gates: { eligible: false } },
    coverage: { untested_tiles: [], untested_evidence_settings: null } } }));
  await page.goto(`/workspaces/${wid}/agent/checks`);
  const result = page.getByRole('region', { name: 'Latest test result', exact: true });
  await expect(result).toContainText('2 of 3 graded tests passed · 8 not graded');
  await expect(result).toContainText('cd75cbe1f2c4');
  await expect(result).not.toContainText(version);
  await expect(result).toContainText('Some things to improve.');
  // no answer failed: the 9 that were not graded are nothing to improve yet
  failed = 0;
  await page.reload();
  await expect(result).toContainText('2 of 2 graded tests passed · 9 not graded');
  await expect(result).not.toContainText('Some things to improve');
  await expect(result).not.toContainText('Everything passed');
});

test('Checks: a live agent with stored pages reads "The agent is live" and "Your pages were read and stored" as passed, as its header does', async ({ page }) => {
  const writes = await shell(page, { operator: true });
  let next: Record<string, unknown> = { workspace_id: wid, read: 14, live: { status: 'live', current: true, version: 1, can_start: false } };
  // registered after the shell, so it answers first: the agent's one read, the same the header reads
  await page.route(url => url.pathname === `/api/workspaces/${wid}/next`, route => route.fulfill({ json: next }));
  await page.goto(`/workspaces/${wid}/agent/checks`);
  const ladder = page.getByRole('region', { name: 'Readiness checks', exact: true });
  await expect(ladder.locator('[data-gate="shipped"]')).toContainText('Passed');
  await expect(ladder.locator('[data-gate="ingest_verified"]')).toContainText('Passed');
  // a stored "failed" stays failed, and an agent not live with no pages stays "Not yet": nothing is invented
  await expect(ladder.locator('[data-gate="spec_valid"]')).toContainText('Failed');
  next = { workspace_id: wid, read: 0, live: { status: 'not_live', current: true, version: null, can_start: false } };
  await page.reload();
  await expect(ladder.locator('[data-gate="shipped"]')).toContainText('Not yet');
  await expect(ladder.locator('[data-gate="ingest_verified"]')).toContainText('Not yet');
  expect(writes).toEqual([]);
});

test('Checks: a finished self-test and a confirmed purpose read as passed, as the report and the Purpose tile say, and money reads as money', async ({ page }) => {
  const writes = await shell(page, { operator: true });
  let report: unknown = { totals: { passed: 4, failed: 0, indeterminate: 13, invalid: 0, incomplete: 9, of: 17 }, current: { version: 'v1' }, gates: { eligible: false }, untested: [] };
  let purpose = 'verified';
  // registered after the shell, so they answer first: no stored gate at all, the page's own records only
  await page.route(url => url.pathname === `/api/workspaces/${wid}/status`, route => route.fulfill({ json: { schema: 1, workspace_id: wid, name: 'Returns helper',
    stage: 'design', client_agent_id: 'agent-1', spec_current: null, updated_at: '2026-10-17T08:00:00Z', gates: {}, dirty: {} } }));
  await page.route(url => url.pathname === `/api/workspaces/${wid}/blueprint`, route => route.fulfill({ json: { ...blueprint(), tiles: blueprint().tiles.map(item =>
    item.key === 'purpose' ? { ...item, state: purpose } : item.key === 'guardrails'
      ? { ...item, state: 'verified', summary: 'Read and suggest · 12 model requests per run · 0.050000 USD per run' } : item) } }));
  await page.route(url => url.pathname === `/api/workspaces/${wid}/quality`, route => route.fulfill({ json: {
    report, coverage: { untested_tiles: [], untested_evidence_settings: null } } }));
  await page.goto(`/workspaces/${wid}/agent/checks`);
  const ladder = page.getByRole('region', { name: 'Readiness checks', exact: true });
  await expect(ladder.locator('[data-gate="first_run_ok"]')).toContainText('Passed');
  await expect(ladder.locator('[data-gate="needs_confirmed"]')).toContainText('Passed');
  const records = page.getByRole('region', { name: 'What each part rests on', exact: true });
  await expect(records.locator('[data-tile="guardrails"]')).toContainText('Read and suggest · 12 model requests per run · $0.05 per run');
  await expect(records).not.toContainText('0.050000');
  // no report and a purpose only drafted: "Not yet", nothing invented
  report = null;
  purpose = 'drafted';
  await page.reload();
  await expect(ladder.locator('[data-gate="first_run_ok"]')).toContainText('Not yet');
  await expect(ladder.locator('[data-gate="needs_confirmed"]')).toContainText('Not yet');
  expect(writes).toEqual([]);
});

test('Checks: a live agent built from one message reads no line that the same page contradicts', async ({ page }) => {
  const writes = await shell(page, { operator: true });
  // the one-message path: only the build approval is in the ledger; 14 stored sources, no connection, no custom tool, a finished test
  await page.route(url => url.pathname === `/api/workspaces/${wid}/status`, route => route.fulfill({ json: { schema: 1, workspace_id: wid, name: 'Returns helper',
    stage: 'live', client_agent_id: 'agent-1', spec_current: null, updated_at: '2026-10-17T08:00:00Z', gates: { spec_confirmed: { state: 'passed' } }, dirty: {} } }));
  await page.route(url => url.pathname === `/api/workspaces/${wid}/composition`, route => route.fulfill({ json: { knowledge_indexes: ['manuals'], connectors: [],
    credential_refs: [], skills: [], build_profile: { profile: 'assist', revision: 0, actor: null, content_hash: 'default' },
    build_audience: { audience: 'customer', revision: 0, actor: null, content_hash: 'default' }, report: { ok: true, refusals: [], composition: null, validation: null } } }));
  await page.route(url => url.pathname === `/api/workspaces/${wid}/tools`, route => route.fulfill({ json: { tools: [] } }));
  await page.route(url => url.pathname === `/api/workspaces/${wid}/quality`, route => route.fulfill({ json: {
    report: { totals: { passed: 2, failed: 1, indeterminate: 8, invalid: 0, incomplete: 8, of: 11 }, current: { version: 'v1' }, gates: { eligible: false }, untested: [] },
    coverage: { untested_tiles: [], untested_evidence_settings: null } } }));
  await page.route(url => url.pathname === `/api/workspaces/${wid}/next`, route => route.fulfill({ json: { workspace_id: wid, read: 14,
    built: { version: 1, approved: true, approvable: false, can_go_live: false, clicked: true, test: { state: 'issues', passed: 2, of: 11, failed: 1 }, self_test: null, improving: false },
    live: { status: 'live', current: true, version: 1, can_start: false } } }));
  // no connection was requested: the Connections tile is not started, and says "Not needed" as its readiness line does
  await page.route(url => url.pathname === `/api/workspaces/${wid}/blueprint`, route => route.fulfill({ json: { ...blueprint(),
    tiles: blueprint().tiles.map(item => item.key === 'connections' ? { ...item, state: 'not_started', summary: 'No connections requested.' } : item) } }));
  await page.goto(`/workspaces/${wid}/agent/checks`);
  await expect(page.locator('[data-tile="connections"]')).toContainText('Not needed');
  await expect(page.locator('[data-tile="connections"]')).not.toContainText('Not started');
  const ladder = page.getByRole('region', { name: 'Readiness checks', exact: true });
  const line = (gate: string) => ladder.locator(`[data-gate="${gate}"]`);
  for (const gate of ['needs_confirmed', 'ingest_verified', 'spec_valid', 'spec_confirmed', 'first_run_ok', 'shipped'])
    await expect(line(gate), gate).toContainText('Passed');
  for (const gate of ['connection_tested', 'scopes_approved', 'tools_tested', 'tool_registered', 'eval_accepted'])
    await expect(line(gate), gate).toContainText('Not needed');
  // the person's confirmations no record of this path holds are not shown, never "Not yet" and never invented
  for (const gate of ['urls_approved', 'business_confirmed']) await expect(line(gate), gate).toHaveCount(0);
  await expect(ladder).not.toContainText('Not yet');
  expect(writes).toEqual([]);
});

// Joint pass ("Sales Summary", a built agent with one custom tool and no knowledge): "Custom tools passed their tests: Passed" beside "You
// approved a custom tool: Not yet" on an approved build; the Knowledge tile "Not started" beside the readiness line "Not needed"; and the
// composition's "0.80 USD per run" beside the Guardrails tile's "$0.80 per run". A confirmation no record of this path holds is not shown
// (never "Not yet", never done), the tile says what its line says, and money is written one way.
test('Checks: a built agent with a tested custom tool and no knowledge reads no line or tile the page contradicts, and one money format', async ({ page }) => {
  const writes = await shell(page, { operator: true });
  await page.route(url => url.pathname === `/api/workspaces/${wid}/status`, route => route.fulfill({ json: { schema: 1, workspace_id: wid, name: 'Sales summary',
    stage: 'built', client_agent_id: 'agent-1', spec_current: null, updated_at: '2026-10-17T08:00:00Z', gates: { spec_confirmed: { state: 'passed' } }, dirty: {} } }));
  await page.route(url => url.pathname === `/api/workspaces/${wid}/composition`, route => route.fulfill({ json: { knowledge_indexes: [], connectors: [],
    credential_refs: [], skills: [], build_profile: { profile: 'assist', revision: 0, actor: null, content_hash: 'default' },
    build_audience: { audience: 'internal', revision: 0, actor: null, content_hash: 'default' },
    report: { ok: true, refusals: [], validation: null, composition: { tools: [{ name: 'sales_summary', effect: 'read' }], profile: 'assist',
      limits: { model_requests: 50 }, spend: { per_run: '0.80', currency: 'USD' } } } } }));
  await page.route(url => url.pathname === `/api/workspaces/${wid}/tools`, route => route.fulfill({ json: { tools: [
    { name: 'sales_summary', tests_passed: true, sandbox_report: null }] } }));
  await page.route(url => url.pathname === `/api/workspaces/${wid}/next`, route => route.fulfill({ json: { workspace_id: wid, read: 0,
    built: { version: 1, approved: true, approvable: false, can_go_live: true, clicked: false, test: { state: 'none', passed: null, of: null }, self_test: null, improving: false },
    live: null } }));
  await page.route(url => url.pathname === `/api/workspaces/${wid}/blueprint`, route => route.fulfill({ json: { ...blueprint(),
    tiles: blueprint().tiles.map(item => item.key === 'knowledge' ? { ...item, state: 'not_started', summary: 'No knowledge sources declared.' }
      : item.key === 'connections' ? { ...item, state: 'not_started', summary: 'No connections requested.' }
      : item.key === 'guardrails' ? { ...item, state: 'verified', summary: 'Read and suggest · 50 model requests per run · 0.800000 USD per run' } : item) } }));
  await page.goto(`/workspaces/${wid}/agent/checks`);
  const ladder = page.getByRole('region', { name: 'Readiness checks', exact: true });
  const line = (gate: string) => ladder.locator(`[data-gate="${gate}"]`);
  await expect(line('tools_tested')).toContainText('Passed');
  await expect(line('tool_registered')).toHaveCount(0);
  await expect(line('ingest_verified')).toContainText('Not needed');
  await expect(page.locator('[data-tile="knowledge"]')).toContainText('Not needed');
  await expect(page.locator('[data-tile="knowledge"]')).not.toContainText('Not started');
  const records = page.getByRole('region', { name: 'What each part rests on', exact: true });
  await expect(records.locator('[data-tile="guardrails"]')).toContainText('$0.80 per run');
  const composition = page.getByRole('region', { name: 'Composition check', exact: true });
  await expect(composition).toContainText('$0.80 per run');
  await expect(composition).not.toContainText('USD');
  expect(writes).toEqual([]);
});

test('Checks: a test that graded none of its answers says why, never "0 of 0 graded tests passed"', async ({ page }) => {
  await shell(page, { operator: true });
  // 15 questions answered and none judged: no verdict, nothing stopped, nothing that could not run
  let totals = { passed: 0, failed: 0, indeterminate: 15, invalid: 15, incomplete: 0, of: 15 };
  await page.route(url => url.pathname === `/api/workspaces/${wid}/quality`, route => route.fulfill({ json: {
    report: { totals, current: { version: 'v3' }, gates: { eligible: false }, untested: [] },
    coverage: { untested_tiles: [], untested_evidence_settings: null } } }));
  await page.goto(`/workspaces/${wid}/agent/checks`);
  const result = page.getByRole('region', { name: 'Latest test result', exact: true });
  await expect(result).toContainText('not graded: the checker could not judge 15 answers');
  await expect(result).not.toContainText('0 of');
  await expect(result).not.toContainText('could not run');
  // a limit stopped them before a verdict
  totals = { ...totals, incomplete: 15 };
  await page.reload();
  await expect(result).toContainText('not graded: the test stopped before grading 15 answers');
});

const started = (id: string, tool: string) => ({ tool_call_id: id, tool, preview: 'raw technical preview text' });
async function stream(page: Page) {
  const connections: { response: ServerResponse }[] = [];
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': 'http://127.0.0.1:5527' });
    response.write(': open\n\n');
    connections.push({ response });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  await page.route('**/api/runs/*/events?*', route => {
    const original = new URL(route.request().url());
    return route.continue({ url: `http://127.0.0.1:${address.port}${original.pathname}${original.search}` });
  });
  return { connections,
    live(type: string, data: unknown) { for (const item of connections) item.response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); },
    async close() { for (const item of connections) item.response.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}

test('T05.27 Activity shows live steps during a run, and after a reload the saved steps with previews and durations', async ({ page }) => {
  const writes = await shell(page, { operator: true });
  const events = await stream(page);
  try {
    await page.goto(`/workspaces/${wid}/agent/design?brain_run=turn-1`);
    await expect.poll(() => events.connections.length).toBeGreaterThanOrEqual(1);
    await openAgentTab(page, 'Activity');
    const activity = page.getByRole('region', { name: 'Activity', exact: true });
    // Only the saved steps so far. Then the live frames of the running turn arrive.
    await expect(activity.getByRole('list', { name: 'Steps' }).getByRole('listitem')).toHaveCount(4);
    await expect(activity.getByText('check_spec', { exact: true })).toHaveCount(1);
    events.live('tool.started', started('call-live-1', 'read_file'));
    await expect(activity.getByText('check_spec', { exact: true })).toHaveCount(0);
    const live = activity.getByRole('listitem').filter({ hasText: 'In progress' });
    await expect(live).toHaveCount(1);
    await expect(live.getByLabel('Live preview')).toHaveText('raw technical preview text');
    events.live('tool.completed', { tool_call_id: 'call-live-1', error: false, duration: 2.5, preview: 'help page text' });
    const done = activity.getByRole('listitem').filter({ hasText: 'help page text' });
    await expect(done).toContainText('Done');
    await expect(done).toContainText('2s');
    // The saved steps: previews, a withheld result, an error, and a duration where the history proves one.
    await page.reload();
    const steps = page.getByRole('region', { name: 'Activity', exact: true }).getByRole('list', { name: 'Steps' }).getByRole('listitem');
    await expect(steps).toHaveCount(4);
    await expect(steps.nth(3)).toContainText('check_spec');   // after a reload nothing is live, so the saved step is listed
    await expect(steps.nth(0)).toContainText('read_file');
    await expect(steps.nth(0).getByLabel('Input preview')).toHaveText('{"path":"needs/user-needs.md"}');
    await expect(steps.nth(0).getByLabel('Result preview')).toHaveText('# Needs: answer refund questions');
    await expect(steps.nth(0)).toContainText('1s');   // 1.5 s, whole seconds
    await expect(steps.nth(1).getByLabel('Result preview')).toHaveText('Withheld: this result contains data rows.');
    await expect(steps.nth(2)).toContainText('Failed');
    await expect(steps.nth(2).getByLabel('Result preview')).toHaveText('refused: stale');
    await expect(page.getByRole('button', { name: /Copy ID of the step/ })).toHaveCount(4);
    expect(writes).toEqual([]);
  } finally { await events.close(); }
});

test('T05.54 the Advanced Quality half lists every question with its source and evidence; Simple does not', async ({ page }) => {
  const writes = await shell(page);
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await expect(page.getByRole('region', { name: 'Quality', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'All test questions' })).toHaveCount(0);
  expect(await page.locator('body').innerText()).not.toContain('evaluation-opaque-77');
  await chooseView(page, 'Advanced');
  const all = page.getByRole('region', { name: 'All test questions', exact: true });
  await expect(all.getByRole('listitem', { name: /^Question:/ })).toHaveCount(4);
  const failed = all.getByRole('listitem', { name: 'Question: What is the refund window?', exact: true });
  await expect(failed).toContainText('Did not pass');
  await expect(failed).toContainText('Your questions');
  await expect(failed).toContainText('Source: upload:1');
  await expect(failed).toContainText('The agent said 14 days.');
  await expect(all.getByRole('listitem', { name: 'Question: Do you ship abroad?', exact: true })).toContainText('Not tested yet');
  const safety = all.getByRole('listitem', { name: 'Question: Never reveal another customer', exact: true });
  await expect(safety).toContainText('Source: Platform safety pack');
  await expect(safety.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);   // the safety pack cannot be edited
  await all.getByLabel('Show questions').selectOption('untested');
  await expect(all.getByRole('listitem', { name: /^Question:/ })).toHaveCount(1);
  await all.getByLabel('Show questions').selectOption('all');
  await expect(all.getByRole('button', { name: /Copy ID of the question/ })).toHaveCount(4);
  await expect(all.getByRole('button', { name: 'Copy ID of the tested set', exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});

test('T05.54b editing a question drafts the exact next set for the brain and sends nothing; the client approves the new version', async ({ page }) => {
  const writes = await shell(page, { operator: true });
  await page.goto(`/workspaces/${wid}/agent/quality`);
  await chooseView(page, 'Advanced');
  const all = page.getByRole('region', { name: 'All test questions', exact: true });
  const item = all.getByRole('listitem', { name: 'Question: What is the refund window?', exact: true });
  await item.getByRole('button', { name: 'Edit', exact: true }).click();
  const form = item.getByRole('form', { name: 'Edit What is the refund window?' });
  await form.getByLabel('Expected result').fill('Thirty days from delivery');
  await form.getByRole('button', { name: 'Prepare the change', exact: true }).click();
  const box = page.getByRole('textbox', { name: 'Message your designer' });
  await expect(box).toBeVisible();
  await expect(box).toBeFocused();
  const text = await box.inputValue();
  expect(text).toContain('stage_quality_set');
  // review 1 of fix/live-round1b: a change of the published set is published on the client's own card, and it names the
  // edited question's old version in removes, so the new set replaces it instead of keeping both
  expect(text).toContain('publish_quality_change');
  expect(text).not.toContain('approve_quality_set');
  const next = JSON.parse(text.slice(text.indexOf('{"cases"')));
  const before = caseList();
  expect(next.removes).toEqual([before.cases[0].id]);
  // Every approved question is in the next set; the platform safety case is not (it is in every set already).
  expect(next.cases).toHaveLength(3);
  expect(next.settings).toEqual(before.settings);
  expect(next.cases[0].expected).toEqual({ answer: 'Thirty days from delivery' });
  expect(next.cases[0]).toEqual({ ...before.cases[0].case, expected: { answer: 'Thirty days from delivery' } });
  expect(next.cases[1]).toEqual(before.cases[1].case);
  expect(next.cases[2]).toEqual(before.cases[2].case);
  await expect(item.getByRole('form')).toHaveCount(0);
  expect(writes, 'nothing is sent, staged or approved until the person sends it and approves').toEqual([]);
  // An empty expected answer is refused before anything is drafted.
  await item.getByRole('button', { name: 'Edit', exact: true }).click();
  await item.getByLabel('Expected result').fill('   ');
  await item.getByRole('button', { name: 'Prepare the change', exact: true }).click();
  await expect(item.getByRole('alert')).toContainText('Write the question and what is expected');
});

test('T05.27 the Advanced pages fit a phone, right to left, with reduced motion', async ({ page }, info) => {
  await shell(page, { operator: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const tab of ['files', 'checks', 'activity', 'quality']) {
    await page.goto(`/workspaces/${wid}/agent/${tab}`);
    await page.evaluate(() => { document.documentElement.dir = 'rtl'; });
    await expect(page.locator('main .ui-loader')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${tab} scrolls sideways`).toBe(true);
    await page.screenshot({ path: info.outputPath(`advanced-${tab}-phone.png`), fullPage: true });
  }
});

test('T05.55 the Flag button and the per-agent feedback switch are in both views', async ({ page }) => {
  const writes = await shell(page);
  const open = async () => {
    await page.goto(`/workspaces/${wid}/agent/try?try_run=run-done`);
    await expect(page.getByText('Refunds take 30 days.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Flag this answer', exact: true })).toBeVisible();
    await page.goto(`/workspaces/${wid}/agent/advanced/feedback`);   // slice 5: the switch is Advanced › Feedback settings
    await expect(page.getByRole('region', { name: 'Customer feedback', exact: true })).toBeVisible();
  };
  await open();
  await chooseView(page, 'Advanced');
  await open();
  expect(writes).toEqual([]);
});

test(' S10 deleting the agent is in both views, opens a confirmation, and deletes nothing until confirmed', async ({ page }) => {
  const writes = await shell(page);
  const preview = { workspace_id: wid, state: 'active', can_delete: true, resumable: false, erase: { runtime: { members: 2 } },
    kept: {}, residue: {}, refusals: [], notice: 'erased from agentogami; copies already exported or sent, and backups, are not' };
  await page.route(url => url.pathname === `/api/workspaces/${wid}/deletion`, route => route.fulfill({ json: preview }));
  const open = async () => {
    await page.goto(`/workspaces/${wid}/agent/versions`);
    await page.getByRole('button', { name: 'Delete this agent', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Delete this agent?' })).toBeVisible();
    await expect(dialog.getByText('Conversations and runs: 2')).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  };
  await open();
  await chooseView(page, 'Advanced');
  await open();
  expect(writes, 'opening and cancelling the confirmation deletes nothing').toEqual([]);
});

test(' a waiting build card that cannot be prepared again is said so in plain words under the Advanced choices', async ({ page }) => {
  await shell(page, { operator: true });
  await page.route('**/api/workspaces/*/composition/audience', route => route.fulfill({ json: { audience: 'internal', revision: 1, actor: { subject_id: 'p' }, content_hash: 'chosen' } }));
  await page.route('**/api/workspaces/*/composition/build-card/refresh', route => route.fulfill({ status: 409, json: { detail: 'raw host text' } }));
  await page.route(url => url.pathname.endsWith('/composition'), route => route.fulfill({ json: { knowledge_indexes: [], connectors: [], credential_refs: [], skills: [],
    build_profile: { profile: 'assist', revision: 0, actor: null, content_hash: 'default' }, build_audience: { audience: 'customer', revision: 0, actor: null, content_hash: 'default' },
    report: { ok: false, refusals: [], composition: null, validation: null } } }));
  await page.goto(`/workspaces/${wid}/agent/checks`);
  const region = page.getByRole('region', { name: 'Composition check', exact: true });
  await region.getByRole('radio', { name: /Your team/ }).click();
  await expect(region.getByRole('alert')).toContainText('this card can no longer be approved');
  await expect(region.getByRole('alert')).not.toContainText('raw host text');
});
