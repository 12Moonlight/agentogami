import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ApiFixError, getApiAuthRevision, subscribe } from '../api/client';
import { acceptCarried, clickCopySelfTest, clickDeliver, decideSpec, readReview, skipSource, testOf } from '../api/designerFlowClient';
import { startEvaluation } from '../api/qualityClient';
import { money } from './money';
import type { ReviewCard } from '../api/designerFlowClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useAfterBuildDecision } from '../hooks/afterBuildDecision';
import { SelfTestState, useQualityView } from './SelfTestState';
import { routeRefusedStart, useLiveView } from './LivePanel';
import { keptNote, liveErrorLine } from './liveErrorLine';
import { LiveReason } from './LiveReason';
import { startLive } from '../api/goLiveClient';
import type { LiveView } from '../api/goLiveClient';
import { AgentSteps, phaseLabel, stepsOf } from './AgentSteps';
import { builtBadge, builtState } from './builtState';
import { builtTestWords, gradedCounts, notRunLine } from './gradedCounts';
import { useDesignerWorking } from './StatusStrip';
import { IngestCards } from './IngestCards';
import { ClientRequestLines } from './ClientRequestLines';
import { RequestTestLines } from './RequestTestLines';
import { GroundingLines } from './GroundingLines';
import { readImprovementHistory } from '../api/improvementClient';
import { readKnowledge } from '../api/knowledgeCardsClient';
import { agentName, shortHash, useCurrentBuild } from './versionName';
import { useViewMode } from '../store/viewMode';
import { useLanguage, useText } from '../i18n';
import type { MessageKey } from '../i18n';
import { Badge, Button, Card } from './ui/primitives';
import { isolate, useHostText, useNumber } from './hostPhrases';
import { friendlyModel } from './modelName';
import { settingLabel, settingValue } from './settingLabels';
import { ClampedText } from './ClampedText';
import './SpecReviewCard.css';
import '../chat/bidi.css';

/** A source in words: the client's pages and documents as the host names them, a connection by the name of its card (`service`), and a
 * connection with no name a neutral "A connection". The credential ref in `key` is never shown. */
function sourceName(item: ReviewCard['sources'][number], t: (key: MessageKey) => string, phrase: (text: string) => string): string {
  return item.kind === 'connection' ? (item.service ?? t('review.source.connection')) : phrase(item.key);
}

const escapeRef = (ref: string) => ref.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
/** Host sentences that carry a credential ref ("Enter the key on the card for mail_account ...") say the connection's name instead, in the
 * language's own quote marks and, in Persian, set apart so a Latin name keeps its place. */
export function nameRefs(text: string, refs: ReadonlyArray<readonly [ref: string, name: string]>, language: string): string {
  const [open, close] = language === 'en' ? ['\u201C', '\u201D'] : ['\u00AB', '\u00BB'];
  return refs.reduce((out, [ref, name]) => out.replace(new RegExp(`(?<![\\w.-])${escapeRef(ref)}(?![\\w.-])`, 'g'),
    () => `${open}${language === 'en' ? name : isolate(name)}${close}`), text);
}

/** 05.37 / ,  Q9, . The owner's review of the built agent: that it is built and usable now, with Go live (the host's
 * Deliver action, the click that only a person can make) and Try it side by side; what the final test said, as a report beside them
 * (owner, 2026-11-27: the test is never a condition for Go live); the evidence behind each setting. The client's one
 * confirmation is the build card; the separate "Approve this exact specification" button below is drawn only while the
 * host still lacks that exact-spec record, and disappears once the build approval has made it. Neither is available to the
 * designer, and nothing here deploys: on a server that serves agents the host's deployer starts the agent after the
 * click, and the live panel below shows what it read back. A changed spec shows a fresh, unapproved card. */
export function SpecReviewCard({ workspaceId, onAsk, attached = [], decisions = true, rawRecord = false }: { workspaceId: string; onAsk?: (text: string) => void; attached?: ReadonlyArray<string>;
  /** Studio redesign slice 3: false where the conversation's cards hold the decisions (Go live, the approval, Start again, Skip, the copy's
   * clicks); this card then only informs, and says where to decide, so a decision is never in two places. */
  decisions?: boolean;
  /** True on Settings › Advanced › Build record, where the person explicitly opened the raw technical record regardless of Simple/Advanced view. */
  rawRecord?: boolean }) {
  const revision = useApiAuthRevision();
  const cache = useQueryClient();
  const queryKey = ['designer-review', revision, workspaceId] as const;
  // D5: the self-test finishes while this page is open and nothing here is told. Until the review has its test report the host is
  // asked again every 3 s; once a report is in, every 15 s. A clicked Go live stops it, and so does an available Go live whose test has
  // finished (passed or found things to improve): Go live is open right after the build, while the test still runs beside it. A hidden
  // tab does not poll (the default), and the workspace events below still refresh it at once.
  const query = useQuery({ queryKey, retry: false, queryFn: ({ signal }) => readReview(workspaceId, signal),
    refetchInterval: current => {
      const card = current.state.data;
      if (!card || card.spec === null || card.deliver.clicked) return false;
      const finished = ['passed', 'issues', 'not_run'].includes(testOf(card).state);
      if (card.deliver.available && finished) return false;
      return card.gates === null ? 3000 : 15000;
    } });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  // Technical details: closed in Simple view, open in Advanced, until the person opens or closes it (kept when the card gains its build).
  const [techOpen, setTechOpen] = useState<boolean | null>(null);
  const alive = useRef(true);
  const inFlight = useRef(false);
  useEffect(() => {
    alive.current = true;
    const refresh = () => { void cache.invalidateQueries({ queryKey }); };
    // `eval_report`, `spec_current_changed` and `status_changed` are what the host emits when a test report is saved or the
    // current design moves on; the review and the quality view both read again.
    const close = subscribe(`/api/workspaces/${encodeURIComponent(workspaceId)}/events`,
      ['file_changed', 'proposal', 'stale', 'gate_update', 'dirty_cascade', 'agent_built', 'eval_report', 'spec_current_changed', 'status_changed'], () => {
        refresh();
        void cache.invalidateQueries({ queryKey: ['quality', revision, workspaceId] });
      });
    return () => { alive.current = false; close(); };
  }, [cache, workspaceId, revision]);
  // A new test report arrived through a read: the Quality view (and its self-test line) is read again with it.
  const reportId = query.data?.gates?.evaluation_id ?? null;
  useEffect(() => { if (reportId) void cache.invalidateQueries({ queryKey: ['quality', revision, workspaceId] }); }, [reportId]);

  // the build is committed after the client's approval, while the designer's turn may still be running.
  useAfterBuildDecision(() => { void cache.invalidateQueries({ queryKey }); void cache.invalidateQueries({ queryKey: ['quality', revision, workspaceId] }); });
  // P13: once something is built, a self-test the host could not start (or continue) says why, here as on the Quality tab.
  const quality = useQualityView(workspaceId, query.data?.spec != null);
  const live = useLiveView(workspaceId, query.data?.spec != null);
  // M7: the agent's own name and "Version N" in Simple view; a short hash only in Advanced.
  const build = useCurrentBuild(workspaceId);
  const { advanced } = useViewMode();
  const t = useText();
  const { language } = useLanguage();
  const host = useHostText();
  const num = useNumber();
  const collator = useMemo(() => new Intl.Collator(language, { sensitivity: 'base', numeric: true }), [language]);
  // What the agent has read (the documents card reads the same entry) and the changes the brain made since the live version (the
  // Versions tab reads the same entry); both only describe, and a host without the route shows nothing.
  const designerWorking = useDesignerWorking(workspaceId);   // a hook: before any early return
  const knowledge = useQuery({ queryKey: ['designer-knowledge', revision, workspaceId], retry: false, queryFn: ({ signal }) => readKnowledge(workspaceId, signal) });
  const isLive = live.data?.status === 'live';
  const history = useQuery({ queryKey: ['improvement-history', workspaceId], retry: false, enabled: query.data?.spec != null && isLive,
    queryFn: ({ signal }) => readImprovementHistory(workspaceId, signal) });
  // Go live passes only once the agent is live, which the server's deployer decides after the click. The review stops polling
  // once Go live was clicked, so a change of the live view (it polls while the server works) reads the review again.
  const liveStatus = live.data?.status;
  const seenLive = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (seenLive.current !== undefined && liveStatus !== seenLive.current) void cache.invalidateQueries({ queryKey });
    seenLive.current = liveStatus;
  }, [liveStatus]);
  // A host that does not serve the review (404) or does not know this person (403) has no review to show.
  if (query.isError && query.error instanceof ApiFixError && (query.error.status === 404 || query.error.status === 403)) return null;
  if (query.isError) return <Card className="spec-review" aria-label="Review your agent">
    <p role="alert">{t('review.unreadable')}</p><Button onClick={() => void query.refetch()}>{t('review.retry')}</Button></Card>;
  const card = query.data;
  const reads = knowledge.data?.jobs ?? [];
  if (!card || (card.phases.length === 0 && card.spec === null && card.draft === null)) return reads.length > 0
    ? <Card className="spec-review" aria-label="Review your agent"><TechnicalDetails open={techOpen ?? advanced} onToggle={setTechOpen} title={t('agent.tech.title')} hint={t('agent.tech.hint')}>
      <IngestCards jobs={reads} /></TechnicalDetails></Card> : null;

  async function run(name: string, action: () => Promise<ReviewCard>) {
    if (inFlight.current) return;
    const started = getApiAuthRevision();
    inFlight.current = true; setBusy(name); setError('');
    try {
      const next = await action();
      if (alive.current && started === getApiAuthRevision()) cache.setQueryData(queryKey, next);
      if (name === 'deliver') void cache.invalidateQueries({ queryKey: ['golive', revision, workspaceId] });
    } catch (reason) {
      if (!alive.current || started !== getApiAuthRevision()) return;
      if (reason instanceof ApiFixError && reason.status === 409) {
        setError(t('review.error.changed'));
        void cache.invalidateQueries({ queryKey });
      } else setError(t('review.error.confirm'));
    } finally { inFlight.current = false; if (alive.current) setBusy(''); }
  }

  // The click is recorded; what the server's deployer made of it is the live view's: failed, starting, waiting or stopped are said
  // here, on the card the designer sends people to, with the retry (Start again, the same action as Where it works).
  const liveState = live.data?.configured && live.data.status !== 'live' && live.data.status !== 'not_live' && live.data.status !== 'off' ? live.data : undefined;
  async function restart(view: LiveView) {
    if (inFlight.current) return;
    const started = getApiAuthRevision();
    inFlight.current = true; setBusy('start'); setError('');
    try {
      const next = await startLive(workspaceId, view.allowed_origins);
      if (alive.current && started === getApiAuthRevision()) cache.setQueryData(['golive', revision, workspaceId], next);
    } catch (reason) {
      if (!alive.current || started !== getApiAuthRevision()) return;
      setError(liveErrorLine(reason, t('live.error')));
      void cache.invalidateQueries({ queryKey: ['golive', revision, workspaceId] });
    } finally { inFlight.current = false; if (alive.current) setBusy(''); }
  }

  const spec = card.spec;
  // Owner, 2026-11-27: once the host says Go live is open, a test or review step that did not pass is a report to read, not something
  // the client must settle first: it is shown as "see the report", never as "needs you" with a warning.
  const steps = stepsOf(card.phases, isLive).map(step => spec && card.deliver.available && step.state === 'attention'
    && (step.key === 'test' || step.key === 'check' || step.key === 'decision') ? { ...step, state: 'report' as const } : step);
  const requests = card.gates?.client_requests ?? [];
  const requestsAccepted = card.gates?.accepted_exceptions.includes('client_requests') ?? false;
  // the click alone is a request; "Go live confirmed" only once the host's live fact passed the Go live phase. A server that
  // does not start agents (the live view's `configured: false`) says so next to the button and after the click, with no receipt or
  // packaging promise, and points to Try & runs, which works before going live.
  const liveNow = card.phases.some(item => item.phase === 'deliver' && item.status === 'passed');
  const offServer = live.data?.configured === false;
  // a customer agent with no model route on this server shows the refusal line below instead of a Go live button that would fail.
  const trouble = steps.find(step => (step.state === 'attention' || step.state === 'stale') && step.reasons.length > 0);
  const state = builtState(card, designerWorking);
  // A connection is named by its card's name, never by its credential ref: the ref inside a host sentence is replaced by that name too.
  const refNames = card.sources.filter(item => item.kind === 'connection').map(item => [item.key, sourceName(item, t, host.phrase)] as const);
  const said = (text: string) => nameRefs(host.phrase(text), refNames, language);
  // One sentence, said once: the step's reasons, the blockers and the Go live reasons often repeat each other.
  const shown = new Set<string>();
  const once = (items: ReadonlyArray<string>) => items.map(said).filter(text => !shown.has(text) && shown.add(text));
  const troubleReasons = trouble ? once(trouble.reasons) : [];
  const blockers = once(card.blockers);
  const deliverReasons = once(card.deliver.reasons);
  // What the panel says of the built agent: built and usable now, and the test's state in plain words (a report, never a condition).
  const test = testOf(card);
  const badge = builtBadge(state, false);
  const counts = test.passed !== null && test.of !== null ? { passed: test.passed, of: test.of } : null;
  // cases a limit stopped before their verdict are not graded: never "things to improve" to fix when no answer failed
  const builtLine = (kind: 'issues' | 'passed') => {
    const words = builtTestWords(kind, counts!.passed, counts!.of, card.gates?.failed ?? test.failed, test.ungraded);
    return t(words.key, Object.fromEntries(Object.entries(words.vars).map(([name, value]) => [name, num(value)])));
  };
  const builtDetail = state === 'improving' ? t('review.built.improving') : state === 'testing' ? t('review.built.testing') : state === 'finishing' ? t('review.built.finishing') : state === 'untested' ? t('review.built.untested')
    : state === 'not_run' ? test.of !== null ? notRunLine(t, num, test.ungraded, test.of) : t('review.built.notTestable')
    : state === 'issues' && !counts ? t('review.built.issuesBare') : counts ? builtLine(state === 'issues' ? 'issues' : 'passed') : '';
  const tryLink = `/workspaces/${encodeURIComponent(workspaceId)}/agent/try`;
  const elsewhere = <p className="spec-review-note">{t('card.decideInTalk')}</p>;
  const approvalLine = card.approval.approved ? <p role="status"><Badge mark tone="success">{t('review.approved')}</Badge></p>
    : !decisions ? elsewhere : <div className="spec-review-actions">
      <Button variant="primary" disabled={busy !== '' || !card.can_approve} onClick={() => void run('approve', () => decideSpec(workspaceId, spec!.spec_hash, 'confirm'))}>
        {t('review.approve')}</Button>
      {card.approval.rejected && <Badge mark tone="warning">{t('review.declinedEarlier')}</Badge>}</div>;
  const names = [...new Set([...(knowledge.data?.sources ?? []).map(source => source.source), ...attached])];
  // "What changed": the brain's own changes that are not in the live version yet (the pending block, or a version after it).
  const served = isLive && !live.data?.current ? Number(live.data?.version?.version.match(/^v?(\d+)$/)?.[1] ?? NaN) : NaN;
  const base = Number.isFinite(served) ? served : null;
  // an earlier version is the live one and this newer build can go live: an improved version is ready, and the one click that
  // switches is Go live on this exact version (the live agent stays as it is until then).
  const improved = isLive && live.data?.current === false && card.deliver.available && !card.deliver.clicked;
  const changes = (history.data?.versions ?? []).filter(block => block.version === null || (base !== null && block.version > base))
    .flatMap(block => block.changes).slice(0, 6);
  return <Card className="spec-review agent-summary" aria-label="Review your agent" aria-busy={busy !== ''}>
    <h2>{t('review.title')}</h2>
    <AgentSteps steps={steps} />
    {trouble && <ul className="agent-steps-reasons" aria-label={t(trouble.label)}>{troubleReasons.map(reason =>
      <li key={reason} dir="auto" className="bidi-auto">{reason}</li>)}</ul>}
    {card.sources.some(item => item.state !== 'resolved') && <ul aria-label="Sources you named">{[...card.sources].sort((a, b) => collator.compare(a.key, b.key)).map(item =>
      <li key={item.key}><span dir="auto" className="bidi-auto">{sourceName(item, t, host.phrase)}</span> {item.state === 'resolved' ? <Badge mark tone="success">{t('review.source.ready')}</Badge>
        : item.state === 'waived' ? <Badge>{t('review.source.skipped')}</Badge>
        : item.state === 'withdrawn' ? <Badge>{t('review.source.withdrawn')}</Badge> : <>
          <Badge mark tone="warning">{t('review.source.waiting')}</Badge> {decisions && <Button disabled={busy !== ''} onClick={() => void run('skip', () => skipSource(workspaceId, item.key))}>{t('review.source.skip', { key: host.name(sourceName(item, t, host.phrase)) })}</Button>}</>}</li>)}</ul>}
    {card.draft && !spec && <div className="spec-review-draft" role="group" aria-label="A first draft to try">
      <h3>{t('review.draft.title')}</h3>
      <ul>{card.draft.report.map(line => <li key={line} dir="auto" className="bidi-auto">{line}</li>)}</ul>
      <p>{t('review.draft.notDone')}</p>
      <ul>{card.draft.untested.map(line => <li key={line} dir="auto" className="bidi-auto">{line}</li>)}</ul>
      {onAsk && <Button disabled={busy !== ''} onClick={() => onAsk(t('review.draft.request'))}>
        {t('review.draft.ask')}</Button>}
    </div>}
    {spec && <>
      {/* Owner, 2026-11-27: built means usable. Go live and Try it side by side as soon as the build is approved; the test is said beside them. */}
      {!card.deliver.clicked ? <div className="spec-review-built" role="group" aria-label={t('review.built.label')}
        data-card={card.deliver.available || card.can_approve ? (improved ? 'version' : 'golive') : undefined}>
        <p><Badge mark tone={badge.tone}>{t(badge.key)}</Badge></p>
        <p role="status" dir="auto" className="bidi-auto"><strong>{t(improved ? 'review.improved.title' : state === 'passed' ? 'review.built.titleTested' : 'review.built.title')}</strong>
          {builtDetail && <> {builtDetail}</>}</p>
        {improved && <p dir="auto" className="bidi-auto">{base !== null ? t('review.improved.live', { n: num(base) }) : t('review.improved.liveBare')}</p>}
        {!card.approval.approved && approvalLine}
        {live.data?.route?.managed && !live.data.route.refused && <p dir="auto" className="bidi-auto spec-review-note">{t('live.route.managedNote')}</p>}
        {live.data?.route?.refused ? <p role="status" dir="auto" className="bidi-auto spec-review-note">{t('live.route.refused')}</p>
          : !decisions ? (card.approval.approved ? elsewhere : null) : <div className="spec-review-actions">
            <Button variant="primary" disabled={busy !== '' || !card.deliver.available} onClick={() => void run('deliver', () => clickDeliver(workspaceId, spec.spec_hash))}>{t(improved ? 'review.improved.switch' : 'review.goLive')}</Button>
            {/* Try & runs works on the committed build before it goes live: a link only, it starts nothing. */}
            <Link className="ui-button ui-button--secondary" to={tryLink}>{t('review.try')}</Link>
            {!card.deliver.available && deliverReasons.map(item => <span key={item} dir="auto" className="bidi-auto">{item}</span>)}</div>}
        {card.approval.approved && <p><Badge mark tone="success">{t('review.approved')}</Badge></p>}
        {offServer && <p className="spec-review-note">{t('review.goLiveOffBefore')}</p>}
      </div> : <>
        {approvalLine}
        {liveNow ? <><p role="status"><Badge mark tone="success">{t('review.goLiveDone')}</Badge></p>
          {keptNote(live.data) && <LiveReason view={live.data!} role="alert" />}</>
          : <div className="spec-review-requested" data-card={live.data?.status === 'failed' ? 'golive' : undefined}>
            {liveState && !offServer ? <GoLiveState workspaceId={workspaceId} view={liveState} busy={busy !== '' || !decisions} onStart={() => void restart(liveState)} />
              : <div role="status"><p><Badge>{t(offServer ? 'review.goLiveRequestedOff' : 'review.goLiveRequested')}</Badge></p>
                {offServer && <p>{t('review.goLiveOff')}</p>}</div>}</div>}
        <p><Link to={tryLink}>{t('review.try')}</Link></p>
      </>}
      {blockers.length > 0 && <ul aria-label="What still blocks approval">{blockers.map(item => <li key={item} dir="auto" className="bidi-auto">{item}</li>)}</ul>}
      {card.gates?.carried && <div className="spec-review-carried">
        <p>{t('review.carried.note')}</p>
        {!card.gates.carried.accepted && decisions && <Button variant="primary" disabled={busy !== ''} onClick={() => void run('carried', () => acceptCarried(workspaceId, spec.spec_hash, card.gates!.report_sha256))}>
          {t('review.carried.accept')}</Button>}
      </div>}
      {card.copy_self_test && decisions && <div className="spec-review-carried">
        <p>{t('review.copySelfTest.note', { money: money(card.copy_self_test.cap_amount, card.copy_self_test.cap_currency, language === 'en' ? undefined : language) })}</p>
        <Button variant="primary" disabled={busy !== ''} onClick={() => void run('copy-self-test', async () => {
          // One press: the owner's click on this exact build first, then the Quality tab's own start, once. A repeat answers the same evaluation.
          const after = card.copy_self_test!.clicked ? card : await clickCopySelfTest(workspaceId, spec.spec_hash, { cap_amount: card.copy_self_test!.cap_amount, cap_currency: card.copy_self_test!.cap_currency });
          await startEvaluation(workspaceId, crypto.randomUUID());
          return after;
        })}>{t('review.copySelfTest.run')}</Button>
      </div>}
      {/* a request in the client's own words that a self-test case failed on, quoted: part of the report */}
      <ClientRequestLines className="spec-review-requests" accepted={requestsAccepted}
        items={requests.map(item => ({ id: item.id, quote: item.quote, question: item.question ?? '', outcome: item.outcome,
          criterion: item.criterion, requestOwn: item.request_own }))} />
      {/* what was tested from the client's own words, met or not, or that nothing was */}
      <RequestTestLines className="spec-review-request-tests" tests={card.gates?.client_request_tests} />
      {/* the answers only the platform's fact check objected to, each with what it objected to: part of the report */}
      <GroundingLines className="spec-review-grounding" accepted={card.gates?.accepted_exceptions.includes('grounding') ?? false}
        items={(card.gates?.grounding ?? []).map(item => ({ id: item.id, question: item.question, quote: item.quote, reason: item.reason, outcome: item.outcome }))} />

      {changes.length > 0 && <section className="agent-summary-part" aria-label="What changed">
        <h3>{base !== null ? t('agent.changed.title', { n: num(base) }) : t('agent.changed.titleBare')}</h3>
        <ul className="agent-changed">{changes.map((change, index) => <li key={index} dir="auto" className="bidi-auto"><span aria-hidden="true">+ </span>{host.change(change.what)}</li>)}</ul>
      </section>}

      <section className="agent-summary-part" aria-label="Quality">
        <h3>{t('agent.quality.title')}</h3>
        <SelfTestState selfTest={quality.data?.self_test} />
        {card.gates ? <p role="status" className="agent-quality"><strong className="agent-quality-number">{num(card.gates.passed)}</strong>{' '}
          <span>{(graded => graded.notGraded > 0 ? t('agent.quality.ofGraded', { graded: num(graded.graded), n: num(graded.notGraded) })
            : t('agent.quality.of', { of: num(card.gates!.of) }))(gradedCounts(card.gates.passed, card.gates.of, card.gates.failed))}</span>
          <br /><Link to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/quality`}>{t('review.seeAll')}</Link></p>
          : <p role="status">{t('review.untested')}</p>}
        {/* a self-test stored before the fact check existed says so, as the Quality tab does; never "met" */}
        {card.gates?.grounding_measured === false && <p>{t('review.groundingNotMeasured')}</p>}
        {card.gates?.recheck && <p>{t(card.gates.recheck.reason === 'instructions_changed' ? 'quality.recheckFocused' : 'quality.recheck', { ran: num(card.gates.of), skipped: num(card.gates.recheck.not_rerun) })}</p>}
        {/* the card where the client approves says which safety checks were not run, never counting them as passed */}
        {(card.gates?.safety_withheld ?? 0) > 0 && <p>{t((card.gates?.safety_cases_run ?? 0) === 0 ? 'quality.withheldNoneRan' : 'quality.withheld',
          { n: num(card.gates?.safety_withheld ?? 0) })}</p>}
        {(card.gates?.own_safety_withheld ?? 0) > 0 && <p>{t('quality.withheldOwn', { n: num(card.gates?.own_safety_withheld ?? 0) })}</p>}
      </section>

      <section className="agent-summary-part" aria-label="What it knows">
        <h3>{t('agent.knows.title')}</h3>
        <p dir="auto" className="bidi-auto">{names.length > 0 ? names.join(' · ') : t('agent.knows.none')}</p>
        <Link to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/knowledge`}>{t('agent.knows.edit')}</Link>
      </section>

      {live.data?.configured && <section className="agent-summary-part" aria-label="Where it works">
        <h3>{t('agent.live.title')}</h3>
        <p dir="auto" className="bidi-auto">{isLive
          ? t(build.number !== null && live.data.current ? 'agent.live.summaryLive' : 'agent.live.summaryLiveBare',
            { n: num(build.number ?? 0), site: live.data.snippet ? t('agent.live.siteYes') : t('agent.live.siteNo') })
          : t('agent.live.summaryNot')}</p>
        <Link to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/live`}>{t('agent.live.manage')}</Link>
      </section>}

      <TechnicalDetails open={techOpen ?? (advanced || rawRecord)} onToggle={setTechOpen} title={t('agent.tech.title')} hint={t('agent.tech.hint')}>
        <p><strong dir="auto" className="bidi-auto">{agentName(spec.name, build, t)}</strong>
          {build.number !== null ? <> · {t('version.number', { n: build.number })}</> : null}
          {(advanced || rawRecord) && <> · {t('version.hashLabel', { hash: shortHash(spec.version) })} · <span translate="no">{spec.spec_hash.slice(0, 12)}</span></>}</p>
        <Phases card={card} said={said} />
        {card.evidence.length > 0 && <div className="spec-review-table-wrap"><table aria-label="Why each setting is what it is">
          <thead><tr><th className="spec-review-setting">{t('review.table.setting')}</th><th>{t('review.table.value')}</th><th>{t('review.table.evidence')}</th></tr></thead>
          <tbody>{card.evidence.map(row => <tr key={`${row.setting}:${row.value}`}>
            <td dir="auto" className="bidi-auto spec-review-setting">{(advanced || rawRecord) ? row.setting : settingLabel(row.setting, t, host.name)}</td>
            <td className="spec-review-value"><span className="spec-review-label" aria-hidden="true">{t('review.table.value')}</span>
              <ClampedText text={(advanced || rawRecord) ? friendlyModel(row.value) : friendlyModel(settingValue(row.value, t, language !== 'en'))} /></td>
            <td className="spec-review-evidence"><span className="spec-review-label" aria-hidden="true">{t('review.table.evidence')}</span>
              <ClampedText lead={t(row.kind === 'client_words' ? 'review.evidence.client' : row.kind === 'page' ? 'review.evidence.page' : 'review.evidence.test')} text={row.evidence} /></td></tr>)}</tbody></table></div>}
        <IngestCards jobs={reads} />
      </TechnicalDetails>
    </>}
    {!spec && <TechnicalDetails open={techOpen ?? (advanced || rawRecord)} onToggle={setTechOpen} title={t('agent.tech.title')} hint={t('agent.tech.hint')}>
      <Phases card={card} said={said} />
      <IngestCards jobs={reads} /></TechnicalDetails>}
    {error && <p role="alert" dir="auto" className="bidi-auto">{error}</p>}
  </Card>;
}

const STATE_TONE: Record<string, 'danger' | 'neutral'> = { failed: 'danger' };

/** After the Go live click, what the server's deployer did with it (the live view): a failure with its reason and Start again, a start
 * or a wait in progress, or a stop with Start again. Only the click's own state is shown here; the channels are on Where it works. */
function GoLiveState({ workspaceId, view, busy, onStart }: { workspaceId: string; view: LiveView; busy: boolean; onStart: () => void }) {
  const t = useText();
  const refusedStart = routeRefusedStart(view);   // Issue 134: a refusal before the serve, said once by the note below
  const failed = view.status === 'failed' && !refusedStart;
  return <div>
    <p role="status"><Badge mark tone={refusedStart ? 'warning' : STATE_TONE[view.status] ?? 'neutral'}>{refusedStart ? t('live.status.refused') : t(`live.status.${view.status}` as MessageKey)}</Badge>
      {view.step && view.status === 'starting' ? <> <span dir="auto" className="bidi-auto">{view.step}</span></> : null}</p>
    {refusedStart ? <p role="status" dir="auto" className="bidi-auto">{t('live.route.refused')}</p>
      : view.reason && <LiveReason view={view} role={failed ? 'alert' : undefined} />}
    <div className="spec-review-actions">
      {view.can_start && <Button variant="primary" disabled={busy} onClick={onStart}>{t('live.start')}</Button>}
      <Link className="ui-button ui-button--secondary" to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/live`}>{t('review.goLiveWhere')}</Link>
    </div>
  </div>;
}

/** The phases as the host reports them, with the current step marked and what each open step still needs. One list for both
 * the built and the not-yet-built card: before a build the client most needs the next step's reason ("Ask the designer for a
 * design"), so neither branch may drop it (T05.37). */
function Phases({ card, said }: { card: ReviewCard; said: (text: string) => string }) {
  const t = useText();
  const { language } = useLanguage();
  return <ol className="spec-review-phases" aria-label="Design phases">{card.phases.map(item =>
    <li key={item.phase} aria-current={item.phase === card.current_phase ? 'step' : undefined}>
      <span>{phaseLabel(item, t, language)}</span>{' '}
      <Badge mark tone={item.status === 'passed' ? 'success' : item.status === 'out_of_date' || item.status === 'failed' ? 'danger' : 'neutral'}>{
        t(`review.status.${item.status}`)}</Badge>
      {item.status !== 'passed' && item.status !== 'blocked' && item.reasons.map(reason => <span key={reason} className="spec-review-reason"> <span dir="auto" className="bidi-auto">{said(reason)}</span></span>)}
    </li>)}</ol>;
}

/** The raw record behind the plain cards: the build with its evidence, version ids and hashes, the phases as the host reports them
 * and what each reading of the client's pages did. Closed in Simple view (only the title shows); open in Advanced view, where it
 * was always shown. A view changes what is shown, never what anyone may do. */
function TechnicalDetails({ open, onToggle, title, hint, children }: { open: boolean; onToggle: (open: boolean) => void; title: string; hint: string; children: ReactNode }) {
  return <details className="agent-technical" open={open} onToggle={event => onToggle(event.currentTarget.open)}>
    <summary>{title}</summary>
    <p className="agent-technical-hint">{hint}</p>
    {children}
  </details>;
}
