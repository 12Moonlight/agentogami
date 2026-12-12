import { BrandMark } from '@agentogami/brand';
import type { QualityFailure, QualityReport, QualityTotals, QualityVersion } from '../api/generated';
import { Badge, Button, Card, EmptyState, ErrorState, Loader, TestRunBar } from './ui/primitives';
import { useViewMode } from '../store/viewMode';
import { AdvancedScope, useLanguage, useText, type MessageKey } from '../i18n';
import { QualityAdvanced } from './QualityAdvanced';
import { SelfTestState, useQualityView } from './SelfTestState';
import { isRawHash, useCurrentBuild, versionWords, type CurrentBuild } from './versionName';
import { caseLineWords, caseReasonWords, ungradedOf, ungradedWords } from './testWords';
import { ImprovementPanel } from './ImprovementPanel';
import { RerunSelfTest } from './RerunSelfTest';
import { useQualityNames } from './qualityNames';
import { useNumber } from './hostPhrases';
import { money } from './money';
import { withParts } from './ui/withParts';
import { ClientRequestLines } from './ClientRequestLines';
import { RequestTestLines } from './RequestTestLines';
import { GroundingLines } from './GroundingLines';
import { qualityRunReason } from './runWords';
import './QualityTab.css';
import '../chat/bidi.css';

/** 05.54 / . The tab shows the engine's stored report card and nothing else: every number, name and
 * reason below is a field of the host's answer. Nothing here grades, scores or rounds a verdict.
 * Adapted from the old Evaluation view (Operate.tsx -> OpsEval); EVAL-CONTRACT 5 shows still-failing cases by name. */

/** The engine's reasons a test run stopped early, in plain words (message keys `quality.stop.<reason>`: en and fa). A reason this
 * page does not know yet is not shown (an engine word): the badge says "Stopped early" alone. `superseded`: the agent was rebuilt, so the old self-test was closed.
 *  `weekly_off`: the client switched the weekly check off while it ran: stopped, never a pass or a fail. */
// `cancelled` is not among them: it is the engine's stop with no more specific reason, and "Stopped early: it was stopped" said it
// twice; the badge says "Stopped early" and the sentence under it (`quality.incompleteNote`) what to do
const stopReasons = ['cap_reached', 'world_lost', 'superseded', 'weekly_off', 'day_limit', 'payment_needed', 'judge_refused'] as const;
const knownStop = (reason: string): reason is typeof stopReasons[number] => (stopReasons as readonly string[]).includes(reason);
/** P55: `source_ended`, the build the self-test was testing ended before any case could run. It is said as a sentence with what
 * to do (not as a clause after "Stopped early:"), so the badge stays short and the sentence stands under it. */
const endedWithBuild = (reason: string | null) => reason === 'source_ended';
const gateKeys = ['complete', 'safety', 'easy', 'overall', 'regressions', 'untested', 'client_requests', 'grounding'] as const;

export { money };

type Say = (key: MessageKey, vars?: Record<string, string | number>) => string;
export function duration(seconds: number, say: Say, num: (value: number) => string = String): string {
  const whole = Math.round(seconds);
  return whole < 60 ? say('quality.duration.s', { s: num(whole) })
    : say('quality.duration.ms', { m: num(Math.floor(whole / 60)), s: num(whole % 60) });
}

const notPassed = (totals: QualityTotals) => totals.failed + totals.indeterminate + totals.invalid;

export function QualityTab({ workspaceId, onAsk }: { workspaceId: string; onAsk: (request: string) => void }) {
  const { advanced } = useViewMode();
  const t = useText();
  const quality = useQualityView(workspaceId);
  if (quality.isError) return <ErrorState title={t('quality.unavailable')} description={t('quality.unavailableText')}>
    <Button onClick={() => void quality.refetch()}>{t('quality.retry')}</Button></ErrorState>;
  if (!quality.data) return <Loader label={t('quality.loading')} />;
  const { report, coverage } = quality.data;
  return <section className="quality-tab" aria-label="Quality" aria-busy={quality.isFetching}>
    <div className="quality-actions" role="group" aria-label="Quality actions">
      <Button variant="ai" className="bm-hover" onClick={() => onAsk(t('quality.request.improve'))}><BrandMark size={16} mono state={"static"} aria-hidden="true" />{t('quality.improve')}</Button>
      <Button onClick={() => onAsk(t('quality.request.review'))}>{t('quality.reviewNew')}</Button>
      <Button onClick={() => onAsk(t('quality.request.add'))}>{t('quality.addMine')}</Button>
      <Button variant="quiet" disabled={quality.isFetching} onClick={() => void quality.refetch()}>{t('quality.refresh')}</Button>
    </div>
    {/* 04.99: the Improve control, the versions made for the client and the weekly alerts are actions, so they show in
        Simple and Advanced alike; a view never changes what the client may do. */}
    <ImprovementPanel workspaceId={workspaceId} onAsk={onAsk} />
    <SelfTestState selfTest={quality.data.self_test} />
    <RerunSelfTest workspaceId={workspaceId} view={quality.data} />
    {report === null
      ? <EmptyState title={t('quality.noResults')} description={t('quality.noResultsText')} />
      : <ReportCard report={report} workspaceId={workspaceId} />}
    <Coverage tiles={report ? report.untested_tiles : coverage.untested_tiles}
      settings={coverage.untested_evidence_settings} />
    {advanced && <AdvancedScope><QualityAdvanced workspaceId={workspaceId} onAsk={onAsk} /></AdvancedScope>}
  </section>;
}

function Coverage({ tiles, settings }: { tiles: readonly string[]; settings: readonly string[] | null }) {
  const t = useText();
  const names = useQualityNames();
  return <section aria-label="Not yet tested" className="quality-coverage quality-section"><h3>{t('quality.coverage.title')}</h3>
    {tiles.length === 0 ? <p>{t('quality.coverage.all')}</p>
      : <><p>{t('quality.coverage.some')}</p><ul>{tiles.map(tile => <li key={tile}>{names.tile(tile)}</li>)}</ul></>}
    {settings === null ? <p>{t('quality.coverage.settingsUntracked')}</p>
      : settings.length === 0 ? <p>{t('quality.coverage.settingsAll')}</p>
        : <><p>{t('quality.coverage.settingsSome')}</p><ul>{settings.map(item => <li key={item}><span dir="auto" className="bidi-auto">{item}</span></li>)}</ul></>}
  </section>;
}

/** M7: a version that is a raw hash is never shown as one in Simple view ("Before: an earlier version", "Now: Version 2"). */
function Version({ version, side, build, advanced }: {
  version: QualityVersion; side: 'before' | 'now'; build: CurrentBuild; advanced: boolean;
}) {
  const t = useText();
  const num = useNumber();
  const words = versionWords(version.version, build, advanced, t);
  const line = isRawHash(version.version) && !advanced
    ? (side === 'before' ? t('version.before') : t('version.now', { version: words }))
    : t(side === 'before' ? 'quality.compare.before' : 'quality.compare.now', { version: words });
  return <li><span>{line}</span><span>{t('quality.passedOf', { passed: num(version.totals.passed), of: num(version.totals.of) })}</span></li>;
}

function ReportCard({ report, workspaceId }: { report: QualityReport; workspaceId: string }) {
  const t = useText();
  const { language } = useLanguage();
  const num = useNumber();
  const names = useQualityNames();
  const { advanced } = useViewMode();
  const build = useCurrentBuild(workspaceId);
  // a case the test world could not run is not one the agent failed: it is counted and listed on its own
  const untested = report.untested ?? [];
  const untestedIds = new Set(untested.map(item => item.id));
  const shown = report.failures.filter(failure => !untestedIds.has(failure.id));
  // a case with no verdict (a limit stopped it first, or the check could not tell) is not graded: its own group, grey, and never
  // counted with the answers that did not pass
  const failures = shown.filter(failure => failure.result === 'failed');
  const ungraded = shown.filter(failure => failure.result !== 'failed');
  const open = notPassed(report.totals) - untested.length;
  const notGraded = Math.max(0, open - report.totals.failed);
  // none graded (and some ran): why, in the words every place uses (testWords.ts), never "0 of 0 graded passed"
  const nothingGraded = ungradedOf({ passed: report.totals.passed, of: report.totals.of, failed: report.totals.failed,
    untested: untested.length, stopped: report.totals.incomplete });
  const allPassed = report.gates.eligible && report.totals.of > 0 && report.totals.passed === report.totals.of;
  const earlier = isRawHash(report.current.version) && build.hash !== null && build.hash !== report.current.version;
  const requests = report.client_requests ?? [];
  const requestsAccepted = report.gates.accepted_exceptions.includes('client_requests');
  const grounding = report.grounding ?? [];   // 
  const passed = { passed: num(report.totals.passed), of: num(report.totals.of) };
  const withheld = report.safety_withheld?.length ?? 0;
  const ownWithheld = report.own_safety_withheld ?? 0;
  // with safety checks withheld, the safety line says what it covers; with none run at all, it says so instead of "yes"
  const safetyRan = report.by_source.safety?.of ?? 0;
  const safetyLine = (withheld + ownWithheld) === 0 ? null : safetyRan === 0 ? t('quality.gate.safetyNone') : 'ran';
  // the parenthesis names what was withheld: the platform's attack checks, the client's own safety checks, or both
  const ranKey: MessageKey = withheld > 0 && ownWithheld > 0 ? 'quality.gate.safetyRanBoth'
    : ownWithheld > 0 ? 'quality.gate.safetyRanOwn' : 'quality.gate.safetyRan';
  return <>
    <Card aria-label="Latest report card" className="quality-summary">
      {/* when no question could run, the headline says so; "0 of N passed" would read as N failures */}
      <h3>{untested.length > 0 && untested.length === report.totals.of ? t('quality.untested.none', { n: num(untested.length) })
        : nothingGraded ? (words => t(words.key as MessageKey, { n: num(words.vars.n), of: num(words.vars.of) }))(ungradedWords(nothingGraded, report.totals.of, 'card'))
        : <>{notGraded > 0 ? t(report.totals.failed > 0 ? 'quality.passedOfGraded' : 'quality.passedOfGradedNone', { passed: passed.passed,
            graded: num(report.totals.passed + report.totals.failed), failed: num(report.totals.failed), n: num(notGraded) })
          : open > 0 ? t('quality.passedOfOpen', { ...passed, open: num(open) }) : t('quality.passedOf', passed)}
        {untested.length > 0 && ` · ${t('quality.untested.count', { n: num(untested.length) })}`}</>}</h3>
      {/* the results of another version than the one under review (the Tests panel speaks of the current one): said under the headline, once */}
      {earlier && <p className="quality-earlier">{t('quality.earlierVersion')}</p>}
      {/* red only for answers that failed; the cases with no verdict are the bar's rest, never a failure */}
      <TestRunBar passed={report.totals.passed} failed={report.totals.failed} total={report.totals.of} />
      {report.recheck && <p>{t(report.recheck.reason === 'instructions_changed' ? 'quality.recheckFocused' : 'quality.recheck', { ran: num(report.totals.of), skipped: num(report.recheck.not_rerun) })}</p>}
      {/* the platform's attack-style safety checks are not sent to the model provider; the card says how many were not run and
          why, so the safety result never reads as covering them. */}
      {withheld > 0 && <p>{t(safetyRan === 0 ? 'quality.withheldNoneRan' : 'quality.withheld', { n: num(withheld) })}</p>}
      {ownWithheld > 0 && <p>{t('quality.withheldOwn', { n: num(ownWithheld) })}</p>}
      <div className="quality-badges">
        {/* Owner, 2026-11-27: the report says what the test found; it never decides Go live. Things to improve are a neutral fact, not a warning. */}
        {/* "Everything passed" only when every question passed: a report the gate accepts with one question failed has things to improve */}
        <Badge mark tone={allPassed ? 'success' : 'neutral'}>{allPassed ? t('quality.allPassed') : t('quality.toImprove')}</Badge>
        {/* a stop is a fact about the run, not a fault of the agent: neutral, never red */}
        {/* production 2026-12-11: a reason this page does not know is an engine word, never the person's: the stop is said without it */}
        {report.incomplete && <Badge mark tone="neutral">{report.incomplete_reason && !endedWithBuild(report.incomplete_reason) && knownStop(report.incomplete_reason)
          ? t('quality.stoppedEarly', { reason: t(`quality.stop.${report.incomplete_reason}` as MessageKey) })
          : t('quality.stoppedEarlyBare')}</Badge>}
        {/* U4: how the judge was checked is for the owner and operator (Advanced), not a baker's report card. The run cost shows in both views (owner 2026-10-20). */}
        {advanced && <Badge tone="neutral">{report.judge.label === 'uncalibrated' ? t('quality.uncalibrated') : report.judge.label}</Badge>}
      </div>
      {/* a request in the client's own words that a case failed on, quoted with our reading of it: part of the report */}
      <ClientRequestLines className="quality-requests" accepted={requestsAccepted}
        items={requests.map(item => ({ id: item.id, quote: item.quote, question: item.name, outcome: item.outcome,
          criterion: item.criterion, requestOwn: item.request_own }))} />
      {/* what was tested from the client's own words, met or not, or that nothing was */}
      <RequestTestLines className="quality-request-tests"
        tests={report.client_request_tests?.map(item => ({ id: item.id, question: item.name, sentence: item.sentence, met: item.met, graded: item.graded }))} />
      {/* the answers only the platform's fact check objected to, with what it objected to: part of the report */}
      <GroundingLines className="quality-grounding" accepted={report.gates.accepted_exceptions.includes('grounding')}
        items={grounding.map(item => ({ id: item.id, question: item.name, quote: item.quote, reason: item.reason, outcome: item.outcome }))} />
      {report.incomplete && endedWithBuild(report.incomplete_reason) && <p>{t('quality.stop.source_ended')}</p>}
      {/* today's day room was used up (the engine's stop): one sentence with how many tests were not graded, and when to run it */}
      {report.incomplete && report.incomplete_reason === 'day_limit' ? <p>{t('quality.dayLimitNote', {
        n: num(report.totals.of - report.totals.passed - report.totals.failed) })}</p>
        // the account could not pay for more test answers (the host's start gate refused them): the build is done, what to do
        : report.incomplete && report.incomplete_reason === 'payment_needed' ? <p data-stop="payment">{t('quality.paymentNote', {
        n: num(report.totals.of - report.totals.passed - report.totals.failed) })}</p>
        : report.incomplete && <p>{t('quality.incompleteNote')}</p>}
      {report.case_counts && <p className="quality-case-counts">{t('quality.caseCounts', {
        written: num(report.case_counts.written), platform: num(report.case_counts.platform) })}</p>}
      <dl className="quality-facts">
        <div><dt>{t('quality.fact.version')}</dt><dd dir="auto" className="bidi-auto">{versionWords(report.current.version, build, advanced, t)}</dd></div>
        <div><dt>{t('quality.fact.cost')}</dt><dd>{money(report.current.cost.settled, report.current.cost.currency, language === 'en' ? undefined : language)}</dd></div>
        <div><dt>{t('quality.fact.time')}</dt><dd>{duration(report.current.active_time_s, t, num)}</dd></div>
        {report.current.completed_at && <div><dt>{t('quality.fact.finished')}</dt><dd>{new Date(report.current.completed_at).toLocaleString(language === 'en' ? undefined : language)}</dd></div>}
      </dl>
      <p className="quality-judge">{advanced ? `${report.judge.model ? `${t('quality.judge.model')} ` : ''}${t('quality.judge.note')}`
        : t('quality.judge.simple')}</p>
      {/* issue #168: the judge is the agent's own model (no other model is configured), so its verdicts are weaker evidence */}
      {report.judge.own_model && <p className="quality-judge">{t('quality.judge.ownModel')}</p>}
    </Card>
    <section aria-label="Before and after" className="quality-compare quality-section"><h3>{t('quality.compare.title')}</h3>
      {report.baseline === null ? <p>{t('quality.compare.none')}</p> : <>
        <ul><Version version={report.baseline} side="before" build={build} advanced={advanced} />
          <Version version={report.current} side="now" build={build} advanced={advanced} /></ul>
        {report.net_passes !== null && <p>{report.net_passes === 0 ? t('quality.net.same')
          : t(report.net_passes > 0 ? 'quality.net.more' : 'quality.net.fewer', { n: num(Math.abs(report.net_passes)) })}</p>}
        <Changes title={t('quality.compare.regressions')} items={report.regressions} />
        <Changes title={t('quality.compare.fixed')} items={report.fixed} /></>}
    </section>
    <Card aria-label="Questions that did not pass" className="quality-failures"><h3>{t('quality.failures.title')}</h3>
      {/* with nothing graded no question passed either: never "Every graded question passed" over no grade */}
      {failures.length === 0 ? <p>{t(report.totals.passed + report.totals.failed === 0 && (ungraded.length > 0 || notGraded > 0) ? 'quality.failures.noneJudged'
        : ungraded.length > 0 || notGraded > 0 ? 'quality.failures.noneGraded'
        : untested.length > 0 ? 'quality.failures.noneThatRan' : 'quality.failures.none')}</p>
        : <ol>{failures.map(failure => <Failure key={failure.id} failure={failure} advanced={advanced} />)}</ol>}
      {report.failures_hidden > 0 && <p>{t('quality.failures.hidden', { n: num(report.failures_hidden) })}</p>}
    </Card>
    {ungraded.length > 0 && <Card aria-label="Questions that were not graded" className="quality-failures quality-not-graded">
      <h3>{t('quality.notGraded.title')}</h3><p>{t('quality.notGraded.text')}</p>
      <ol>{ungraded.map(failure => <Failure key={failure.id} failure={failure} advanced={advanced} notGraded />)}</ol></Card>}
    {untested.length > 0 && <Card aria-label="Questions that could not run" className="quality-failures quality-untested">
      <h3>{t('quality.untested.title')}</h3>
      <p>{t('quality.untested.ran', { ran: num(report.totals.of - untested.length), of: num(report.totals.of) })} {t('quality.untested.text')}</p>
      <ul>{untested.map(item => <li key={item.id}><strong dir="auto" className="bidi-auto">{item.name}</strong>{' '}
        {item.passed_before && <Badge mark tone="warning">{t('quality.untested.passedBefore')}</Badge>}{' '}
        <span dir="auto" className="bidi-auto">{plainReason(item.why)}</span></li>)}</ul></Card>}
    <details className="quality-detail"><summary>{advanced ? t('quality.judged.title') : t('quality.judged.simple')}</summary>
      <ul>{gateKeys.map(key => key === 'safety' && safetyLine !== null && safetyLine !== 'ran' ? <li key={key}>{safetyLine}</li>
        : <li key={key}>{t(key === 'safety' && safetyLine === 'ran' ? ranKey : `quality.gate.${key}`)}: {
          key === 'grounding' && report.grounding_measured === false ? t('quality.notMeasured')
            : key === 'client_requests' && report.client_request_tests?.length === 0 ? t('request.tests.noneShort')
            : (report.gates[key] ?? true) ? t('quality.yes') : t('quality.no')}</li>)}</ul>
      <p>{t('quality.needsPercent', { percent: num(report.gates.overall_percent) })}</p>
      {report.gates.accepted_exceptions.length > 0 && <p>{withParts(t('quality.acceptedBy'), {
        names: <span dir="auto" className="bidi-auto">{report.accepted_risks.map(risk => risk.name).join('; ')}</span> })}</p>}
      <h4>{t('quality.byKind')}</h4>
      <ul>{Object.entries(report.by_source).map(([key, totals]) => <li key={key}>{names.source(key)}: {t('quality.passedOf', { passed: num(totals.passed), of: num(totals.of) })}</li>)}</ul>
      <h4>{t('quality.byPart')}</h4>
      <ul>{Object.entries(report.by_tile).map(([key, totals]) => <li key={key}>{names.tile(key)}: {t('quality.passedOf', { passed: num(totals.passed), of: num(totals.of) })}</li>)}</ul>
      {report.requires_version_approval && <p>{t('quality.neverApplied')}</p>}
    </details>
  </>;
}

function Changes({ title, items }: { title: string; items: readonly { id: string; name: string; before: string; after: string }[] }) {
  if (items.length === 0) return null;
  return <><h4>{title}</h4><ul>{items.map(item => <li key={item.id}><span dir="auto" className="bidi-auto">{item.name}</span></li>)}</ul></>;
}

/** The judge's reasons arrive as quoted JSON strings ("The answer begins \"x\"..."): the person reads the sentence, not the quoting. */
export function plainReason(line: string): string {
  // the grader writes one line per check with its verdict in front (`failed: "<reason>"`): the person reads the reason, which says the verdict
  const judged = /^(?:passed|failed|cannot_tell|unverified): (".*")$/s.exec(line.trim());
  const text = judged ? judged[1] : line.trim();
  if (text.length > 1 && text.startsWith('"') && text.endsWith('"')) {
    try { const parsed: unknown = JSON.parse(text); if (typeof parsed === 'string') return parsed; } catch { /* Not JSON: show as written. */ }
  }
  return line;
}

function Failure({ failure, advanced, notGraded = false }: { failure: QualityFailure; advanced: boolean; notGraded?: boolean }) {
  const t = useText();
  const num = useNumber();
  const names = useQualityNames();
  // a case the checker did not judge stores its lines one after another ("no valid verdict", then the provider's answer): one sentence
  const judged = notGraded ? caseReasonWords(failure.why.map(plainReason)) : null;
  return <li className="quality-failure"><h4 dir="auto" className="bidi-auto">{failure.name}</h4>
    <div className="quality-badges">{notGraded ? <Badge mark tone="neutral">{t('quality.result.notGraded')}</Badge>
      : <Badge mark tone={failure.result === 'failed' ? 'danger' : 'warning'}>{names.result(failure.result)}</Badge>}
      {failure.before === 'passed' && <Badge mark tone="warning">{t('quality.passedBefore')}</Badge>}
      {advanced && <Badge tone="neutral">{names.tile(failure.tile)}</Badge>}</div>
    {/* a question not graded whose answer was not kept may never have been asked: no "The agent answered:" before nothing */}
    {failure.answer == null && notGraded ? <p>{t('quality.noAnswer')}</p>
      : <p><strong>{t('quality.answered')}</strong> {failure.answer == null
        ? t('quality.noAnswer') : <span dir="auto" className="bidi-auto">{failure.answer}</span>}</p>}
    {failure.expected.length > 0 && <div><strong>{names.expected(failure.expected_kind)}:</strong>
      <ul>{failure.expected.map(line => <li key={line} dir="auto" className="bidi-auto">{line}</li>)}</ul></div>}
    <div><strong>{t(notGraded ? 'quality.whyNotGraded' : 'quality.why')}</strong><ul>{judged
      ? <li dir="auto" className="bidi-auto">{t(judged.key as MessageKey)}</li>
      : failure.why.map(line => { const own = caseLineWords(plainReason(line));
        const trials = /^confirmed: (\d+) of (\d+) trials passed$/.exec(line);
        return <li key={line} dir="auto" className="bidi-auto">{own ? t(own.key as MessageKey)
          : trials ? t('quality.trials', { passed: num(Number(trials[1])), of: num(Number(trials[2])) })
          : qualityRunReason(t, line) ?? plainReason(line)}</li>; })}</ul></div>
  </li>;
}
