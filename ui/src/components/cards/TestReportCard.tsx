import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { FlaskConical } from 'lucide-react';
import { ApiFixError, getApiAuthRevision } from '../../api/client';
import { acceptCarried, clickCopySelfTest, readReview, testOf, type ReviewCard } from '../../api/designerFlowClient';
import { startEvaluation } from '../../api/qualityClient';
import { useApiAuthRevision } from '../../hooks/useApiAuthRevision';
import { useLanguage, useText } from '../../i18n';
import { ClientRequestLines } from '../ClientRequestLines';
import { GroundingLines } from '../GroundingLines';
import { gradedCounts, notRunLine } from '../gradedCounts';
import { ungradedOf } from '../testWords';
import { useNumber } from '../hostPhrases';
import { money } from '../money';
import { RequestTestLines } from '../RequestTestLines';
import { RerunSelfTest } from '../RerunSelfTest';
import { SelfTestState, useQualityView } from '../SelfTestState';
import { reviewInterval } from '../StatusStrip';
import { useCurrentBuild } from '../versionName';
import { Button, IconTile, TestRunBar } from '../ui/primitives';
import './cards.css';

/** Studio redesign slice 3: the final test's report as a card in the conversation, made by the host from the stored report and never from
 * the designer's words (invariant 2). It arrives by itself when the test ends (S6), says what it found, and never holds back Go live:
 * "See what failed" opens the cases and "Test again" is the person's own press; the hand-off back to the designer when it has not
 * spoken since stays SelfTestNotice's, under this card. While the test runs, the count under the conversation
 * (SelfTestProgress) is the card. A copy of an agent that came with no results, or with carried results, asks its click here too. */
/** Whether the test report card offers "Run the self-test again": a stored report (also one none of whose questions ran), or a self-test
 * that could not start or stopped. The notice under the card reads it, so the action shows once. */
export function reportOffersRerun(card: ReviewCard | undefined, stopped: unknown): boolean {
  if (!card?.spec) return false;
  const state = testOf(card).state;
  return state === 'passed' || state === 'issues' || (card.gates !== null && (state === 'none' || state === 'not_run')) || Boolean(stopped);
}

export function TestReportCard({ workspaceId, onAskFix }: { workspaceId: string; onAskFix?: (note: string) => void }) {
  const t = useText();
  const num = useNumber();
  const { language } = useLanguage();
  const revision = useApiAuthRevision();
  const cache = useQueryClient();
  const queryKey = ['designer-review', revision, workspaceId] as const;
  const review = useQuery({ queryKey, retry: false, queryFn: ({ signal }) => readReview(workspaceId, signal),
    refetchInterval: current => reviewInterval(current.state.data) });
  const card = review.data;
  const quality = useQualityView(workspaceId, card?.spec != null);
  const build = useCurrentBuild(workspaceId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  if (!card?.spec) return null;
  const spec = card.spec;
  const test = testOf(card);
  const gates = card.gates;
  // a stored report is a finished test, also from a host whose review card carries no `test` summary yet
  const finished = test.state === 'passed' || test.state === 'issues' || (test.state === 'none' && gates !== null);
  // a stored report none of whose questions ran is shown as not run, never as "0 of N passed"
  const notRun = test.state === 'not_run' && gates !== null;
  const stopped = quality.data?.self_test;   // P13: the test could not start, or stopped
  const copyOffer = card.copy_self_test ?? null;
  const carried = gates?.carried && !gates.carried.accepted ? gates.carried : null;
  if (!finished && !notRun && !stopped && !copyOffer && !carried) return null;

  async function run(action: () => Promise<ReviewCard>) {
    if (inFlight.current) return;
    const started = getApiAuthRevision();
    inFlight.current = true; setBusy(true); setError('');
    try {
      const next = await action();
      if (started === getApiAuthRevision()) cache.setQueryData(queryKey, next);
    } catch (reason) {
      setError(reason instanceof ApiFixError && reason.status === 409 ? t('review.error.changed') : t('review.error.confirm'));
      void cache.invalidateQueries({ queryKey });
    } finally { inFlight.current = false; setBusy(false); }
  }
  const passed = test.passed ?? gates?.passed ?? null;
  const of = test.of ?? gates?.of ?? null;
  const hasIssues = test.state === 'issues' || (finished && passed !== null && of !== null && passed < of);
  const counts = gradedCounts(passed ?? 0, of ?? 0, gates?.failed ?? test.failed);
  const nothingGraded = finished && passed !== null && of !== null
    ? ungradedOf({ passed, of, failed: gates?.failed ?? test.failed, untested: gates?.untested, stopped: gates?.incomplete, ungraded: test.ungraded }) : null;
  // no answer failed, the rest was never graded: nothing to fix yet, only the rest to run (Test again), never "Ask designer to fix"
  const onlyNotGraded = counts.notGraded > 0 && counts.failed === 0;
  const requests = gates?.client_requests ?? [];
  const grounding = gates?.grounding ?? [];
  const details = requests.length > 0 || grounding.length > 0 || (gates?.client_request_tests?.length ?? 0) > 0 || (gates?.safety_withheld ?? 0) > 0;
  return <section className="talk-card" aria-label="Test report" data-state={test.state}>
    <header><IconTile icon={FlaskConical} tone={test.state === 'passed' ? 'success' : 'primary'} />
      <div><h3>{t('card.test.title')}</h3>
        <p className="talk-card-meta">{build.number !== null ? t('card.test.versionN', { n: num(build.number) }) : t('card.test.version')}</p></div></header>
    <SelfTestState selfTest={stopped} />
    {notRun && <p className="talk-card-meta">{notRunLine(t, num, test.ungraded, test.of ?? gates?.of ?? 0)}</p>}
    {/* a report none of whose answers was graded says why, never "0 of 0 graded passed" */}
    {nothingGraded && <p className="talk-card-meta">{notRunLine(t, num, nothingGraded, of ?? 0)}</p>}
    {finished && !nothingGraded && passed !== null && of !== null && <>
      {/* cases a limit stopped before their verdict are not graded: the count is of the graded ones, and the rest is said */}
      <p className="talk-card-big"><strong className="nums">{num(passed)}</strong> <span>{counts.notGraded > 0
        ? t('card.test.ofGradedPassed', { graded: num(counts.graded), n: num(counts.notGraded) }) : t('card.test.ofPassed', { of: num(of) })}</span></p>
      {/* red only for answers that failed (an older host sends no count: every case not passed, as before) */}
      <TestRunBar passed={passed} failed={gates?.failed ?? of - passed} total={of} />
      <p className="talk-card-meta">{t(passed === of ? 'card.test.allGood' : onlyNotGraded ? 'card.test.notFinished' : 'card.test.report')}</p></>}
    {details && <details className="talk-card-details"><summary>{t('card.test.found')}</summary>
      <ClientRequestLines className="spec-review-requests" accepted={gates?.accepted_exceptions.includes('client_requests') ?? false}
        items={requests.map(item => ({ id: item.id, quote: item.quote, question: item.question ?? '', outcome: item.outcome,
          criterion: item.criterion, requestOwn: item.request_own }))} />
      <RequestTestLines className="spec-review-request-tests" tests={gates?.client_request_tests} />
      <GroundingLines className="spec-review-grounding" accepted={gates?.accepted_exceptions.includes('grounding') ?? false}
        items={grounding.map(item => ({ id: item.id, question: item.question, quote: item.quote, reason: item.reason, outcome: item.outcome }))} />
      {(gates?.safety_withheld ?? 0) > 0 && <p>{t((gates?.safety_cases_run ?? 0) === 0 ? 'quality.withheldNoneRan' : 'quality.withheld', { n: num(gates?.safety_withheld ?? 0) })}</p>}
    </details>}
    {carried && <div className="talk-card-note"><p>{t('review.carried.note')}</p>
      <Button variant="primary" disabled={busy} onClick={() => void run(() => acceptCarried(workspaceId, spec.spec_hash, gates!.report_sha256))}>{t('review.carried.accept')}</Button></div>}
    {copyOffer && <div className="talk-card-note">
      <p>{t('review.copySelfTest.note', { money: money(copyOffer.cap_amount, copyOffer.cap_currency, language === 'en' ? undefined : language) })}</p>
      <Button variant="primary" disabled={busy} onClick={() => void run(async () => {
        // One press: the owner's click on this exact build first, then the Quality tab's own start, once. A repeat answers the same evaluation.
        const after = copyOffer.clicked ? card! : await clickCopySelfTest(workspaceId, spec.spec_hash, { cap_amount: copyOffer.cap_amount, cap_currency: copyOffer.cap_currency });
        await startEvaluation(workspaceId, crypto.randomUUID());
        return after;
      })}>{t('review.copySelfTest.run')}</Button></div>}
    <div className="talk-card-actions">
      {hasIssues && !onlyNotGraded && onAskFix && <Button variant="secondary" onClick={() => onAskFix(t('card.test.askFixPrompt'))}>{t('card.test.askFix')}</Button>}
      {finished && <Link className="ui-button ui-button--quiet" to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/advanced/tests`}>
        {t(hasIssues && !onlyNotGraded ? 'card.test.seeFailed' : 'card.test.seeAll')}</Link>}
      {reportOffersRerun(card, stopped) && quality.data && <RerunSelfTest workspaceId={workspaceId} view={quality.data} variant="secondary" />}
    </div>
    {error && <p role="alert" className="talk-card-error">{error}</p>}
  </section>;
}
