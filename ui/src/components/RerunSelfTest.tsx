import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { readReview } from '../api/designerFlowClient';
import { ApiFixError, getApiAuthRevision } from '../api/client';
import { startEvaluation } from '../api/qualityClient';
import type { QualityView } from '../api/generated';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useLanguage, useText } from '../i18n';
import { Button } from './ui/primitives';
import { useHostText } from './hostPhrases';
import { money } from './money';
import './RerunSelfTest.css';
import { answeredByPaymentDialog } from './paymentRefusal';
import '../chat/bidi.css';

const IDLE_POLL_MS = 15_000;          // NET-NEW: how often the review read is asked again while the button shows
const HIDE_AFTER_START_MS = 10_000;   // NET-NEW: after a start is accepted the button stays away while the running state reaches the page

/** The Quality tab's "Run the self-test again" (only the client's own press runs a finished self-test of the same build again). Shown when
 * the tab has a report and no self-test is running (the live count's read, and the host's own "retrying" state). A press posts a request id that
 * is kept while the outcome is unknown (a transport failure or a 5xx), so a retry of the same press answers the same evaluation; a definite refusal (4xx)
 * ends that press, the next one has a new id, and the refusal is shown as the host wrote it. */
export function RerunSelfTest({ workspaceId, view, variant = 'primary' }: { workspaceId: string; view: QualityView;
  /** secondary beside the design page's notice, where Continue is the primary action. */
  variant?: 'primary' | 'secondary' }) {
  const t = useText();
  const host = useHostText();
  const { language } = useLanguage();
  const revision = useApiAuthRevision();
  const cache = useQueryClient();
  const showing = useRef(false);   // the button is on screen: read by the poll below
  const review = useQuery({ queryKey: ['designer-review', revision, workspaceId], retry: false,
    queryFn: ({ signal }) => readReview(workspaceId, signal),
    // Only while this control matters: lightly while the button is on screen (NET-NEW, 15 s), so a self-test the designer started hides it, and
    // every 5 s while one runs, so the button comes back when it ends. Not at all when there is no report to run again, or the host is retrying.
    refetchInterval: current => current.state.data?.self_test ? 5000 : showing.current ? IDLE_POLL_MS : false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [started, setStarted] = useState(false);
  const requestId = useRef<string | null>(null);   // one per press, reused until the host accepts it
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!started) return;
    const timer = setTimeout(() => setStarted(false), HIDE_AFTER_START_MS);
    return () => clearTimeout(timer);
  }, [started]);
  const report = view.report;
  showing.current = Boolean(report && !review.data?.self_test && !view.self_test?.retrying && !started);
  if (!report || !showing.current) return null;

  async function press() {
    if (inFlight.current) return;   // a double click sends once
    const asked = getApiAuthRevision();
    inFlight.current = true; setBusy(true); setError('');
    try {
      // A self-test the designer started since this page last looked: the read says so, and nothing is posted.
      if ((await review.refetch()).data?.self_test) return;
      // The account may have changed while that read was out: nothing is posted under another one.
      if (!alive.current || asked !== getApiAuthRevision()) return;
      requestId.current ??= crypto.randomUUID();
      await startEvaluation(workspaceId, requestId.current);
      requestId.current = null;
      if (alive.current) setStarted(true);
      await Promise.all([cache.invalidateQueries({ queryKey: ['quality', revision, workspaceId] }),
        cache.invalidateQueries({ queryKey: ['designer-review', revision, workspaceId] })]);
    } catch (reason) {
      if (!alive.current || asked !== getApiAuthRevision()) return;
      // A 4xx is final for this press, so the next press has a NEW id: the host answers a repeat of the same id with the same refusal ("already
      // running", "no approved set"), so keeping it would leave the button stale. The one 409 that is not final is "still being admitted; repeat it
      // in a moment" (`quality_route._answer_replay`): there a new id is still safe, because a second start of a build whose evaluation is running is
      // itself refused ("already running"). Only a transport failure or a 5xx leaves the outcome unknown, and there the same press keeps its id
      // (the host answers the same evaluation, or the same refusal).
      if (reason instanceof ApiFixError && reason.status >= 400 && reason.status < 500) requestId.current = null;
      setError(answeredByPaymentDialog(reason) ? '' : reason instanceof ApiFixError && reason.message ? reason.message : t('quality.rerun.failed'));
    } finally { inFlight.current = false; if (alive.current) setBusy(false); }
  }
  const cost = money(report.current.cost.settled, report.current.cost.currency, language === 'en' ? undefined : language);
  return <div className="quality-rerun" aria-label="Run the self-test again" role="group">
    <Button variant={variant} disabled={busy} aria-busy={busy} onClick={() => void press()}>{t('quality.rerun.button')}</Button>
    {/* the run's cost is summed from what each case recorded: a run that recorded none says no price (never "$0.00") */}
    <p className="quality-rerun-note">{report.current.cost.settled > 0 ? t('quality.rerun.note', { cost }) : t('quality.rerun.noteBare')}</p>
    {busy && <p role="status">{t('quality.rerun.starting')}</p>}
    {error && <p role="alert" dir="auto" className="bidi-auto">{host.phrase(error)}</p>}
  </div>;
}
