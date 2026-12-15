import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

// Studio redesign slice 2: the status strip's pure decision (src/components/nextStep.ts), compiled with the repo's own TypeScript.
const directory = resolve(import.meta.dirname, '../.cache/next-step');
mkdirSync(directory, { recursive: true });
const compiled = resolve(directory, 'nextStep.mjs');
const transpile = name => ts.transpileModule(readFileSync(resolve(import.meta.dirname, `../src/components/${name}.ts`), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText.replace(/from '\.\/testWords'/g, "from './testWords.mjs'");
writeFileSync(resolve(directory, 'testWords.mjs'), transpile('testWords'));
writeFileSync(compiled, transpile('nextStep'));
after(() => rmSync(directory, { recursive: true }));
const { nextStep, openCards, goLiveHeader, besideHeader } = await import(pathToFileURL(compiled).href);

const test0 = { state: 'none', passed: null, of: null, done: null, total: null };
const base = { signedIn: true, outOfCredits: false, approval: null, question: false, key: null, pages: null, working: null, queued: 0,
  sendFailed: false, trouble: null, built: null, live: null, liveOff: false, waiting: 0, unhappy: null, conversations: null, read: null, talk: null };
const built = (over = {}) => ({ version: 1, approved: true, approvable: false, canGoLive: true, clicked: false, test: { ...test0, state: 'passed', passed: 18, of: 20 }, improving: false, ...over });
const serving = (over = {}) => ({ status: 'live', current: true, version: 1, canStart: false, stillServing: null, ...over });

// One case per row of the plan's table, in the table's order; `row` is the row the strip must show.
const rows = [
  [1, { signedIn: false }, { kind: 'link', to: 'signin' }],
  [1, { outOfCredits: true }, { kind: 'link', to: 'billing' }],
  [2, { approval: 'build' }, { kind: 'jump', target: 'build' }],
  [3, { question: true }, { kind: 'jump', target: 'question' }],
  [4, { key: 'Shop' }, { kind: 'jump', target: 'key' }],
  [5, { pages: { ticked: 18, total: 52 } }, { kind: 'jump', target: 'pages' }],
  [6, { working: { step: 'Reading your pages', seconds: 100 } }, null],
  [7, { built: built({ test: { ...test0, state: 'running', done: 12, total: 40 } }) }, { kind: 'jump', target: 'golive' }],
  [8, { trouble: 'failed' }, { kind: 'jump', target: 'trouble' }],
  [9, { built: built() }, { kind: 'jump', target: 'golive' }],
  [10, { built: built({ clicked: true, canGoLive: false }), live: serving({ status: 'starting', version: null }) }, null],
  [11, { built: built({ version: 3 }), live: serving({ current: false, version: 2 }) }, { kind: 'jump', target: 'version' }],
  [12, { built: built({ clicked: true, canGoLive: false }), live: serving(), waiting: 2 }, { kind: 'link', to: 'inbox' }],
  [13, { built: built({ clicked: true, canGoLive: false }), live: serving(), unhappy: 3 }, { kind: 'link', to: 'unhappy' }],
  [14, {}, null],
  [15, { built: built({ clicked: true, canGoLive: false }), live: serving(), conversations: 41 }, null],
];

for (const [row, over, action] of rows) test(`row ${row}: ${JSON.stringify(over).slice(0, 90)}`, () => {
  const step = nextStep({ ...base, ...over });
  assert.equal(step.row, row);
  if (action === null) assert.equal(step.action, null);
  else for (const [key, value] of Object.entries(action)) assert.equal(step.action?.[key], value, key);
});

test('a live quiet agent offers "Talk to your agent": the team chat, the public page once on, or turning the public link on', () => {
  const quiet = { built: built({ clicked: true, canGoLive: false }), live: serving(), conversations: 0 };
  const team = nextStep({ ...base, ...quiet, talk: 'team' });
  assert.deepEqual([team.row, team.action?.kind, team.action?.to, team.action?.label.key], [15, 'link', 'team-chat', 'strip.do.talk']);
  const open = nextStep({ ...base, ...quiet, talk: 'public' });
  assert.deepEqual([open.action?.kind, open.action?.to, open.action?.label.key], ['link', 'public-chat', 'strip.do.talk']);
  const shut = nextStep({ ...base, ...quiet, talk: 'public-off' });
  assert.deepEqual([shut.action?.kind, shut.action?.to, shut.action?.label.key], ['link', 'public-link', 'strip.do.publicLink']);
  assert.equal(nextStep({ ...base, ...quiet, talk: null }).action, null, 'nothing to talk to: no action');
  assert.equal(nextStep({ ...base, ...quiet, talk: 'team', waiting: 2 }).row, 12, 'people waiting still come first');
});

test('a draft the designer has not had a turn on does not say a turn finished; after a turn it still does', () => {
  const fresh = nextStep({ ...base, noTurn: true });
  assert.deepEqual([fresh.row, fresh.state, fresh.happening, fresh.action], [14, 'draft', null, null]);
  assert.deepEqual(fresh.exists.map(fact => fact.key), ['strip.fact.nothingBuilt']);
  assert.equal(nextStep({ ...base, noTurn: false }).happening.key, 'strip.finished');
  assert.equal(nextStep({ ...base }).happening.key, 'strip.finished', 'a read that does not say keeps the sentence it always had');
  // a built version is a finished turn whatever the flag says
  assert.equal(nextStep({ ...base, noTurn: true, built: built({ clicked: true, canGoLive: false }), live: serving({ status: 'stopped' }) }).happening?.key, 'strip.finishedBuilt');
});

test('the order: a waiting card wins over work in progress, and work in progress over a built version', () => {
  assert.equal(nextStep({ ...base, approval: 'build', working: { step: null, seconds: 1 }, built: built() }).row, 2);
  assert.equal(nextStep({ ...base, working: { step: null, seconds: 1 }, built: built() }).row, 6);
  assert.equal(nextStep({ ...base, signedIn: false, approval: 'build' }).row, 1);
  // a running test with Go live open (row 7) is shown before an old failure (row 8): the person can act on a version that exists
  assert.equal(nextStep({ ...base, trouble: 'failed', built: built({ test: { ...test0, state: 'running', done: 1, total: 4 } }) }).row, 7);
});

test('a version that is not approved yet says "Approve and go live"; an approved one "Go live"', () => {
  assert.equal(nextStep({ ...base, built: built({ approved: false, approvable: true, canGoLive: false }) }).action.label.key, 'strip.do.approveGoLive');
  assert.equal(nextStep({ ...base, built: built() }).action.label.key, 'strip.do.goLive');
});

test('no action of the strip posts anything: every one is a jump, a link or a suggestion for the message box', () => {
  const kinds = new Set(rows.map(([, over]) => nextStep({ ...base, ...over }).action?.kind).filter(Boolean));
  for (const kind of kinds) assert.ok(['jump', 'link', 'fill'].includes(kind), kind);
});

test('the quiet designer (S1): the line says it finished and what exists; proof round 2, bug 7a: it suggests no words (the designer may be asking for files)', () => {
  const step = nextStep({ ...base, read: 18 });
  assert.equal(step.happening.key, 'strip.finished');
  assert.deepEqual(step.exists.map(item => item.key), ['strip.fact.nothingBuilt', 'strip.fact.read']);
  assert.equal(step.action, null);
  assert.deepEqual(nextStep({ ...base, read: 1 }).exists[1], { key: 'strip.fact.readOne', vars: { n: 1 } }, 'one source, not "1 sources"');
});

test('proof round 2, bug 4: a live team agent that needs one restart for its team chat says so, and the strip jumps to the card that restarts', () => {
  const quiet = { built: built({ clicked: true, canGoLive: false }), live: serving(), conversations: 0, talk: null };
  const step = nextStep({ ...base, ...quiet, teamRestart: true });
  assert.deepEqual([step.row, step.happening.key, step.action?.kind, step.action?.target, step.action?.label.key], [15, 'strip.teamRestart', 'jump', 'golive', 'strip.do.restart']);
  assert.deepEqual(openCards({ ...base, ...quiet, teamRestart: true }), ['golive']);
  assert.equal(nextStep({ ...base, ...quiet, teamRestart: true, waiting: 2 }).row, 12, 'people waiting still come first');
  assert.equal(nextStep({ ...base, ...quiet, teamRestart: false }).action, null);
});

test('a message sent while the designer works is said to wait (L4)', () => {
  assert.equal(nextStep({ ...base, working: { step: null, seconds: null }, queued: 1 }).happening.key, 'strip.workingQueued');
});

test('state words: Draft before a build, Built after, Going live while the server starts it, Live once served (W4: never "Being built")', () => {
  assert.equal(nextStep(base).state, 'draft');
  assert.equal(nextStep({ ...base, built: built() }).state, 'built');
  assert.equal(nextStep({ ...base, built: built({ clicked: true }), live: serving({ status: 'starting' }) }).state, 'going-live');
  assert.equal(nextStep({ ...base, built: built({ clicked: true }), live: serving() }).state, 'live');
});

test('the dock lists every open card in the strip order', () => {
  assert.deepEqual(openCards({ ...base, approval: 'build', key: 'Shop', pages: { ticked: 1, total: 2 }, built: built() }), ['build', 'key', 'pages', 'golive']);
  assert.deepEqual(openCards({ ...base, built: built({ version: 3 }), live: serving({ current: false }) }), ['version']);
  assert.deepEqual(openCards({ ...base, built: built({ clicked: true }), live: serving() }), []);
});

test('a built version the designer is improving says so, and Go live stays open', () => {
  const step = nextStep({ ...base, built: built({ improving: true }) });
  assert.equal(step.row, 9);
  assert.ok(step.exists.some(item => item.key === 'strip.fact.improving'));
});

test('on a server that does not start agents a clicked Go live is a saved request, never "going live"', () => {
  const step = nextStep({ ...base, built: built({ clicked: true, canGoLive: false }), liveOff: true });
  assert.equal(step.happening.key, 'strip.requestedOff');
  assert.equal(step.state, 'built');
});

test('review F2: while version 1 still serves and version 2 starts, the agent is live with version 1', () => {
  const step = nextStep({ ...base, built: built({ version: 2, clicked: true, canGoLive: false }), live: serving({ status: 'waiting', version: 2, stillServing: 1 }) });
  assert.equal(step.state, 'live');
  assert.equal(step.row, 10);
  assert.deepEqual(step.exists[0], { key: 'strip.fact.liveN', vars: { n: 1 } });
});

test('a clicked version whose server stopped it offers Start again on the card', () => {
  const step = nextStep({ ...base, built: built({ clicked: true, canGoLive: false }), live: serving({ status: 'stopped', canStart: true }) });
  assert.equal(step.row, 10);
  assert.equal(step.action.target, 'golive');
});

// Proof round 1 (2026-11-30), bug 3: the strip named the wrong next step.
test('3a: while the designer works (a build running), the working line and its clock win over a key or a page list waiting', () => {
  const working = { step: 'Building your agent', seconds: 30 };
  const key = nextStep({ ...base, key: 'HubSpot contacts', working });
  assert.equal(key.row, 6);
  assert.equal(key.tone, 'working');
  assert.equal(key.action, null);
  assert.equal(nextStep({ ...base, pages: { ticked: 3, total: 9 }, working }).row, 6);
  // the waiting key card is not lost: the dock still lists it, and it is the strip's line again once the work ends
  assert.deepEqual(openCards({ ...base, key: 'HubSpot contacts', working }), ['key']);
  assert.equal(nextStep({ ...base, key: 'HubSpot contacts' }).row, 4);
});

test('3c: an approval that is not the build (a background task) is never called "ready to build"', () => {
  const step = nextStep({ ...base, approval: 'other' });
  assert.equal(step.row, 2);
  assert.equal(step.happening.key, 'strip.asks');
  assert.equal(step.action.kind, 'jump');
  assert.equal(step.action.target, 'build');
  assert.equal(step.action.label.key, 'strip.do.reviewAsk');
  assert.equal(nextStep({ ...base, approval: 'build' }).happening.key, 'strip.approval');
  assert.deepEqual(openCards({ ...base, approval: 'other' }), ['build']);
});

test('a test none of whose questions ran, or a version that cannot be self-tested, says not tested, never a zero or "being tested"', () => {
  const none = nextStep({ ...base, built: built({ test: { ...test0, state: 'not_run', of: 17 } }) });
  assert.deepEqual(none.exists.map(item => item.key), ['strip.fact.builtN', 'strip.fact.notRun']);
  assert.equal(none.exists[1].vars.of, 17);
  assert.equal(none.action?.target, 'golive', 'Go live stays open');
  const never = nextStep({ ...base, built: built({ test: { ...test0, state: 'not_run' } }) });
  assert.deepEqual(never.exists.map(item => item.key), ['strip.fact.builtN', 'strip.fact.notTestable']);
});

test('a built version with no test set is never "being tested"; while the designer works it says nothing of a test, otherwise it says it was not tested yet', () => {
  const noTest = built({ test: { ...test0, state: 'none' } });
  const keys = facts => nextStep({ ...base, built: noTest, ...facts }).exists.map(item => item.key);
  // no test of this build exists, and the designer being at work does not make one run: nothing is said of a test
  assert.deepEqual(keys({ working: { step: 'Writing the tests', seconds: 20 } }), ['strip.fact.builtN'], 'the designer is still at work: no test is claimed');
  assert.deepEqual(keys({ question: true }), ['strip.fact.builtN', 'strip.fact.notTested'], 'the designer waits for an answer');
  assert.deepEqual(keys({ approval: 'other' }), ['strip.fact.builtN', 'strip.fact.notTested'], 'the designer waits for an approval');
  assert.deepEqual(keys({}), ['strip.fact.builtN', 'strip.fact.notTested'], 'the designer is done and no test exists');
  // a self-test that reports its progress is running, whatever the review's test state says
  const progress = built({ test: { ...test0, state: 'none', done: 3, total: 10 } });
  assert.deepEqual(nextStep({ ...base, built: progress, working: { step: null, seconds: 5 } }).exists.map(item => item.key), ['strip.fact.builtN', 'strip.fact.testing'], 'a self-test with progress is being tested');
  const running = built({ test: { ...test0, state: 'running' } });
  assert.deepEqual(nextStep({ ...base, built: running }).exists.map(item => item.key), ['strip.fact.builtN', 'strip.fact.testingBare'], 'a running self-test is being tested');
});

test('a live agent stopped at its day limit says so before anything else of the live agent, and offers words for the designer', () => {
  const live = { built: built({ clicked: true, canGoLive: false }), live: serving(), conversations: 41 };
  const dayLimit = { amount: 'USD 5.00', at: '14:05' };
  const step = nextStep({ ...base, ...live, dayLimit, waiting: 2, unhappy: 3, talk: 'public' });
  assert.deepEqual([step.row, step.tone, step.happening.key, step.happening.vars], [12, 'trouble', 'strip.dayLimit', dayLimit]);
  assert.deepEqual([step.action?.kind, step.action?.text?.key, step.action?.label.key], ['fill', 'strip.fill.dayLimit', 'strip.do.raiseLimit']);
  assert.equal(nextStep({ ...base, ...live, dayLimit: null, waiting: 2 }).happening.key, 'strip.waiting', 'no notice: the waiting people as before');
  assert.equal(nextStep({ ...base, ...live, dayLimit, working: { step: null, seconds: 3 } }).row, 6, "the designer's work still comes first");
});

test('a self-test whose cases a limit stopped before their verdict counts the graded ones and says the rest plainly', () => {
  // production 2026-12-11: 2 passed, 1 failed, 8 not graded of 11 read "2 of 11 tests passed"
  const stopped = nextStep({ ...base, built: built({ test: { ...test0, state: 'issues', passed: 2, of: 11, failed: 1 } }) });
  assert.deepEqual(stopped.exists[1], { key: 'strip.fact.testsGraded', vars: { passed: 2, graded: 3, n: 8 } });
  const all = nextStep({ ...base, built: built({ test: { ...test0, state: 'issues', passed: 10, of: 11, failed: 1 } }) });
  assert.deepEqual(all.exists[1], { key: 'strip.fact.tests', vars: { passed: 10, of: 11 } }, 'every case graded: as before');
  const older = nextStep({ ...base, built: built({ test: { ...test0, state: 'issues', passed: 2, of: 11 } }) });
  assert.deepEqual(older.exists[1], { key: 'strip.fact.tests', vars: { passed: 2, of: 11 } }, 'an older host without the count: as before');
});

test('one place chooses why a finished test graded nothing, from the stored reason of each case', async () => {
  const { ungradedOf } = await import(pathToFileURL(resolve(directory, 'testWords.mjs')).href);
  assert.equal(ungradedOf({ passed: 0, of: 15, failed: 0 }), 'no_verdict', 'answered, the checker judged none');
  assert.equal(ungradedOf({ passed: 0, of: 15, failed: 0, untested: 15 }), 'could_not_run', 'the test world ran none');
  assert.equal(ungradedOf({ passed: 0, of: 15, failed: 0, untested: 3, stopped: 12 }), 'stopped', 'a limit stopped them');
  assert.equal(ungradedOf({ passed: 0, of: 15, failed: 0, ungraded: 'stopped' }), 'stopped', "the host's own reading wins");
  assert.equal(ungradedOf({ passed: 0, of: 15, failed: 1 }), null, 'one graded answer: the counts are shown');
  assert.equal(ungradedOf({ passed: 0, of: 15 }), null, 'an older host without the failed count: as before');
  assert.equal(ungradedOf({ passed: null, of: null, failed: 0 }), null, 'nothing to read');
});

test('every place says a test that graded nothing in English and Persian, with the singular for one question', async () => {
  const { ungradedWords } = await import(pathToFileURL(resolve(directory, 'testWords.mjs')).href);
  const messages = resolve(import.meta.dirname, '../src/i18n/messages');
  const read = lang => Object.assign({}, ...readdirSync(messages).filter(name => name.endsWith(`.${lang}.json`) || name === `${lang}.json`)
    .map(name => JSON.parse(readFileSync(resolve(messages, name), 'utf8'))));
  const [en, fa] = [read('en'), read('fa')];
  for (const why of ['could_not_run', 'stopped', 'no_verdict']) for (const place of ['fact', 'dock', 'card', 'notice']) {
    const { key, vars } = ungradedWords(why, 15, place);
    assert.deepEqual(vars, { of: 15, n: 15 });
    assert.ok(en[key] && fa[key], `${why} at ${place}: ${key} in both languages`);
    if (why !== 'could_not_run') assert.ok(en[`${key}.one`] && fa[`${key}.one`], `${key}.one`);
  }
  const card = en[ungradedWords('no_verdict', 15, 'card').key];
  assert.match(card, /could not judge/);
  assert.doesNotMatch(card, /could not run|0 of/, 'answered questions never read as "could not run" or "0 of N passed"');
});

test('the header says why a finished test graded nothing: not judged, stopped, or could not run', () => {
  const fact = test => nextStep({ ...base, built: built({ test: { ...test0, ...test } }) }).exists[1];
  assert.deepEqual(fact({ state: 'not_run', of: 15, ungraded: 'no_verdict' }), { key: 'strip.fact.notJudged', vars: { of: 15, n: 15 } });
  assert.deepEqual(fact({ state: 'not_run', of: 15, ungraded: 'stopped' }).key, 'strip.fact.notFinished');
  assert.deepEqual(fact({ state: 'not_run', of: 15, ungraded: 'could_not_run' }).key, 'strip.fact.notRun');
  assert.deepEqual(fact({ state: 'issues', passed: 0, of: 15, failed: 0 }).key, 'strip.fact.notJudged', 'never "0 of 15 tests passed"');
});

test('a self-test the checker\'s provider stopped says so in the header, with the Quality tab\'s own sentence; other stops add nothing', async () => {
  const { stopWords, KEEP_ON_PHONE } = await import(pathToFileURL(resolve(directory, 'testWords.mjs')).href);
  const facts = test => nextStep({ ...base, built: built({ test: { ...test0, ...test } }) }).exists.map(item => item.key);
  assert.deepEqual(facts({ state: 'issues', passed: 4, of: 17, failed: 0, stop: 'judge_refused' }),
    ['strip.fact.builtN', 'strip.fact.testsGraded', 'quality.stop.judge_refused']);
  assert.deepEqual(facts({ state: 'not_run', of: 15, ungraded: 'no_verdict', stop: 'judge_refused' }),
    ['strip.fact.builtN', 'strip.fact.notJudged', 'quality.stop.judge_refused']);
  assert.deepEqual(facts({ state: 'issues', passed: 4, of: 17, failed: 0, stop: 'day_limit' }), ['strip.fact.builtN', 'strip.fact.testsGraded']);
  assert.deepEqual(facts({ state: 'running', stop: 'judge_refused' }), ['strip.fact.builtN', 'strip.fact.testingBare'], 'a new test runs: no old stop');
  assert.equal(stopWords('judge_refused').key, 'quality.stop.judge_refused');
  assert.equal(stopWords(null), null);
  // on a phone the not graded part and the stop stay; "version 1 is built" waits for a wider screen
  for (const key of ['strip.fact.testsGraded', 'strip.fact.notJudged', 'strip.fact.notFinished', 'strip.fact.notRun', 'quality.stop.judge_refused'])
    assert.ok(KEEP_ON_PHONE.has(key), key);
  assert.ok(!KEEP_ON_PHONE.has('strip.fact.builtN') && !KEEP_ON_PHONE.has('strip.fact.tests'));
});

test('a case the checker did not judge says one sentence, the most specific cause of its stored lines; other lines are said as before', async () => {
  const { caseReasonWords } = await import(pathToFileURL(resolve(directory, 'testWords.mjs')).href);
  const noVerdict = 'the automatic checker could not judge this answer (no valid verdict); run the self-test again';
  const closed = "the model provider refused the judge's access (its account or key), so the request was not sent again; the case stays unjudged";
  const policy = "the model provider's safety or policy system refused the judge's request, so it was not sent again; the case stays unjudged";
  const fault = "the judge's model request had a temporary fault at the model provider; this is not a fault of the agent";
  const earlier = 'not judged: the model provider refused an earlier judge request of this self-test, so the judge was not asked again; this is not a fault of the agent';
  const key = lines => caseReasonWords(lines)?.key ?? null;
  assert.equal(key([noVerdict, closed]), 'quality.whyLine.judgeDeclined');
  assert.equal(key([closed, noVerdict]), 'quality.whyLine.judgeDeclined', 'the order of the lines does not matter');
  assert.equal(key([noVerdict, policy]), 'quality.whyLine.judgeDeclined');
  assert.equal(key([earlier]), 'quality.whyLine.judgeStopped');
  assert.equal(key([noVerdict, fault]), 'quality.whyLine.judgeFault');
  assert.equal(key([noVerdict]), 'quality.whyLine.noVerdict');
  assert.equal(key(['run stopped before completing (limit_reached: budget)']), null, 'another reason is said as before');
  assert.equal(key([]), null);
});

test('a new turn keeps the strip on what it last read of the same agent, never another agent', async () => {
  const { keptForAgent } = await import(pathToFileURL(compiled).href);
  const facts = { built: { version: 4 } };
  // the read of the turn before (key: 'agent-next', revision, workspace, run on screen)
  assert.equal(keptForAgent('ws_a')(facts, { queryKey: ['agent-next', 1, 'ws_a', 'run_1'] }), facts, 'built version 4 stays shown');
  assert.equal(keptForAgent('ws_b')(facts, { queryKey: ['agent-next', 1, 'ws_a', 'run_1'] }), undefined, 'another agent shows nothing of it');
  assert.equal(keptForAgent('ws_a')(undefined, undefined), undefined, 'the first read of the page has nothing to keep');
});

// A run that stopped at a limit says which one (the host's `run.limit`, one of the fixed reasons), in one sentence per kind; a limit this
// build has no sentence for, or an older host that sends none, keeps the general sentence.
const LIMITS = ['budget', 'model_requests', 'tool_calls', 'active_time', 'deadline', 'context', 'denials', 'no_progress'];
const stripWords = language => JSON.parse(readFileSync(resolve(import.meta.dirname, `../src/i18n/messages/redesign.${language}.json`), 'utf8'));

test('a run that stopped at a known limit gets that limit\'s sentence, and keeps the Try again action', () => {
  for (const limit of LIMITS) {
    const step = nextStep({ ...base, trouble: 'limit', limit });
    assert.deepEqual([step.row, step.tone, step.happening.key], [8, 'trouble', `strip.trouble.limit.${limit}`], limit);
    assert.deepEqual([step.action?.kind, step.action?.target, step.action?.label.key], ['jump', 'trouble', 'strip.do.tryAgain'], limit);
  }
});

test('a limit the strip has no sentence for, or none at all, says the general sentence as before', () => {
  for (const limit of [undefined, null, '', 'depth', 'something_new', 'constructor', '__proto__', 'strip.dayLimit']) {
    const step = nextStep({ ...base, trouble: 'limit', limit });
    assert.equal(step.happening.key, 'strip.trouble.limit', String(limit));
    assert.equal(step.action?.label.key, 'strip.do.tryAgain', String(limit));
  }
});

test('a limit only changes the sentence of a run that stopped at a limit', () => {
  for (const trouble of ['failed', 'unknown', 'interrupted']) assert.equal(nextStep({ ...base, trouble, limit: 'budget' }).happening.key, `strip.trouble.${trouble}`, trouble);
  assert.equal(nextStep({ ...base, trouble: null, limit: 'budget' }).row, 14);
});

test('every limit sentence is in English and in Persian, with the same placeholders, and the general sentence stays', () => {
  const en = stripWords('en'), fa = stripWords('fa');
  assert.ok(en['strip.trouble.limit'] && fa['strip.trouble.limit']);
  for (const limit of LIMITS) {
    const key = `strip.trouble.limit.${limit}`;
    assert.ok(en[key] && fa[key], key);
    assert.deepEqual([...en[key].matchAll(/\{(\w+)\}/g)].map(match => match[1]), [...fa[key].matchAll(/\{(\w+)\}/g)].map(match => match[1]), key);
    assert.notEqual(en[key], en['strip.trouble.limit'], key);
  }
});

test('out of credits says so first, and that the live agents stopped answering only when the account has one', () => {
  const none = nextStep({ ...base, outOfCredits: true, built: built() });
  assert.equal(none.row, 1);
  assert.deepEqual(none.happening, { key: 'strip.noCredits' });
  assert.deepEqual(none.action, { kind: 'link', to: 'billing', label: { key: 'strip.do.addCredits' } });
  const live = nextStep({ ...base, outOfCredits: true, liveAgents: true, built: built({ clicked: true, canGoLive: false }), live: serving() });
  assert.deepEqual(live.happening, { key: 'strip.noCreditsLive' });
  assert.equal(nextStep({ ...base, liveAgents: true }).row, 14, 'a live agent alone says nothing of credits');
});

// The header's "Go live" (the agent page's one go-live control): its state follows the same facts as the strip.
test('the header says Go live, Go live with version N, Live, or nothing to put live, from the true state', () => {
  assert.deepEqual(goLiveHeader({ ...base }), { kind: 'none' }, 'nothing built: no go-live click to offer');
  assert.deepEqual(goLiveHeader({ ...base, working: { step: null, seconds: 3 } }), { kind: 'none' });
  assert.deepEqual(goLiveHeader({ ...base, built: built({ version: 1 }) }), { kind: 'ready', version: 1 });
  assert.deepEqual(goLiveHeader({ ...base, built: built({ version: 1, approved: false, approvable: true, canGoLive: false }) }), { kind: 'ready', version: 1 },
    'not approved yet: the same one click approves and goes live');
  assert.deepEqual(goLiveHeader({ ...base, built: built({ version: 1, test: { ...test0, state: 'running', done: 2, total: 9 } }) }), { kind: 'ready', version: 1 },
    'the test is a report: Go live is open while it runs');
  assert.deepEqual(goLiveHeader({ ...base, built: built({ version: 3 }), live: serving({ current: false, version: 2 }) }), { kind: 'newer', version: 3, live: 2 });
  assert.deepEqual(goLiveHeader({ ...base, built: built({ clicked: true, canGoLive: false }), live: serving() }), { kind: 'live', version: 1 });
  assert.deepEqual(goLiveHeader({ ...base, built: built({ clicked: true, canGoLive: false }), live: serving({ status: 'starting', version: null }) }), { kind: 'going' });
  assert.deepEqual(goLiveHeader({ ...base, built: built({ clicked: true, canGoLive: false }), live: serving({ status: 'failed', canStart: true }) }), { kind: 'failed' });
  assert.deepEqual(goLiveHeader({ ...base, built: built({ clicked: true, canGoLive: false }), live: serving({ status: 'stopped', canStart: true }) }), { kind: 'stopped' });
  assert.deepEqual(goLiveHeader({ ...base, built: built({ clicked: true, canGoLive: false }), liveOff: true }), { kind: 'requested' });
  assert.deepEqual(goLiveHeader({ ...base, built: built({ canGoLive: false, approvable: false }) }), { kind: 'blocked', version: 1 }, 'built, neither click open');
  // a newer version that is not ready yet does not take the place of the one that is live
  assert.deepEqual(goLiveHeader({ ...base, built: built({ version: 3, canGoLive: false, approvable: false }), live: serving({ current: false, version: 2 }) }), { kind: 'live', version: 2 });
});

test('beside the header, the strip says the state only: it offers no second go-live (Go live, Start again, See what changed)', () => {
  for (const facts of [{ built: built({ test: { ...test0, state: 'running', done: 1, total: 4 } }) }, { built: built() },
    { built: built({ clicked: true, canGoLive: false }), live: serving({ status: 'failed', canStart: true }) },
    { built: built({ clicked: true, canGoLive: false }), live: serving({ status: 'stopped', canStart: true }) },
    { built: built({ version: 3 }), live: serving({ current: false, version: 2 }) }]) {
    const step = nextStep({ ...base, ...facts });
    assert.equal(step.action?.kind, 'jump', JSON.stringify(facts));
    const beside = besideHeader(step);
    assert.equal(beside.action, null, JSON.stringify(facts));
    assert.deepEqual([beside.row, beside.happening, beside.exists], [step.row, step.happening, step.exists], 'the words stay');
  }
  // every other action stays: the header does not do them
  for (const facts of [{ approval: 'build' }, { question: true }, { key: 'Shop' }, { trouble: 'failed' }, { signedIn: false },
    { built: built({ clicked: true, canGoLive: false }), live: serving(), waiting: 2 },
    { built: built({ clicked: true, canGoLive: false }), live: serving(), teamRestart: true }]) {
    const step = nextStep({ ...base, ...facts });
    assert.deepEqual(besideHeader(step), step, JSON.stringify(facts));
  }
});

test('the plan\'s live agents all in use: the strip says so in place of "Ready to go live" and never offers Go live or Start again', () => {
  for (const over of [{ built: built() }, { built: built({ test: { ...test0, state: 'running', done: 12, total: 40 } }) },
    { built: built({ clicked: true, canGoLive: false }), live: serving({ status: 'stopped', canStart: true }) }]) {
    const full = nextStep({ ...base, ...over, slotFull: true });
    assert.equal(full.action?.label.key, 'dock.slotFull', JSON.stringify(over));
    if (!over.live) assert.equal(full.happening?.key, 'strip.slotFull');
    assert.notEqual(nextStep({ ...base, ...over }).action?.label.key, 'dock.slotFull');
  }
  // a newer version beside the live one needs no new live slot
  assert.equal(nextStep({ ...base, built: built({ version: 3 }), live: serving({ current: false, version: 2 }), slotFull: true }).row, 11);
});
