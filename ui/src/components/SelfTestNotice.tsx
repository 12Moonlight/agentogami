import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { readAutopilot, readReview } from '../api/designerFlowClient';
import { designerClient } from '../api/designerClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useText, type MessageKey } from '../i18n';
import { stopWords, ungradedOf, ungradedWords } from './testWords';
import { gradedCounts } from './gradedCounts';
import { Button } from './ui/primitives';
import { useNumber } from './hostPhrases';
import { useQualityView } from './SelfTestState';
import { RerunSelfTest } from './RerunSelfTest';
import { reportOffersRerun } from './cards/TestReportCard';

/** One notice at the end of the design conversation when the agent's self-test has finished and the designer has not spoken since. Outside
 * an autopilot window a turn of the designer never starts by itself, so the designer's "I will report when it finishes" cannot be kept; this
 * puts the result in front of the person with one button that sends the hand-off as a normal message (the composer's own send path).
 *
 * RF-21: inside the autopilot window the client's build approval bound (`readAutopilot`, the host's own read), the host starts the designer's
 * turn by itself when the self-test ends. The notice then says so, reads the conversation again at the live count's pace until that turn
 * appears (it becomes the latest run, which ends the notice), and keeps the button as the way on if no turn comes (the host never starts
 * a second turn when the person has spoken since the self-test ended).
 *
 * No message in the saved conversation carries a time, so "the designer has not spoken since" is read from the run ids, remembered in this
 * browser (`localStorage`, one small record per agent): when the self-test is seen running, the designer's latest run is noted; when its
 * report appears and that run is still the latest, the report is "newer than the designer's last message". A newer designer run, or a press of
 * the button, ends it. A report seen for the first time with no such record (the page was closed meanwhile) counts only when it finished in the
 * last 12 hours (NET-NEW: long enough to come back after a meal or a night's start, short enough that an old test never asks to continue).
 * That fallback cannot see a designer message sent from another device: the saved conversation and the run results carry no time anywhere in the
 * client (checked: transcript messages, `latest_run_id`, `RunResult`), so "the latest designer message is older than `completed_at`" cannot be tested
 * without a new host field. Until the transcript gives a time, the 12 hours and the pressed-once record are the only guards.
 *
 *  (owner, production 2026-11-05): ANY finished report counts, also one whose cases the checker could not grade (13 passed, 1 with no
 * result showed nothing, so the owner typed "any update?" and the designer started a new paid self-test). Such a report also offers the
 * client's own "Run the self-test again" (`RerunSelfTest`, the Quality tab's route and request-id rule) beside Continue, unless the test
 * report card above already offers it (one action once per panel). A self-test seen
 * running whose report arrives after a newer designer run is not dropped: no turn was offered that report yet, so it is keyed to the latest
 * run when it finished within the 12 hours (the same fresh rule as a report seen with no record). */
const EVERY_MS = 5000;                  // the same pace as the live count (SelfTestProgress)
const FRESH_MS = 12 * 60 * 60 * 1000;   // NET-NEW (see above)
const SENDING_MS = 30_000;               // NET-NEW: how long an unconfirmed press hides the notice in other tabs (and after a reload mid-send)
/** `sending`: when a press put its hand-off on the way. It is replaced by `done` only once the run is ADMITTED, and removed when the send fails. */
type Marker = { evaluation: string | null; run: string; done: boolean; sending?: number };
const inFlight = (marker: Marker | null) => Boolean(marker?.sending && Date.now() - marker.sending < SENDING_MS);
const keyOf = (workspaceId: string) => `agentogami_selftest_notice:${workspaceId}`;

function readMarker(workspaceId: string): Marker | null {
  try {
    const value = JSON.parse(localStorage.getItem(keyOf(workspaceId)) ?? 'null') as Partial<Marker> | null;
    return value && typeof value.run === 'string' && typeof value.done === 'boolean' && (value.evaluation === null || typeof value.evaluation === 'string')
      ? { evaluation: value.evaluation ?? null, run: value.run, done: value.done, ...(typeof value.sending === 'number' ? { sending: value.sending } : {}) } : null;
  } catch { return null; }
}

export function SelfTestNotice({ workspaceId, latestRunId, idle, onContinue }: {
  workspaceId: string; latestRunId: string;
  /** The designer is not working and nothing is queued, being sent, or kept as a failed attempt. */
  idle: boolean;
  /** Sends the hand-off through the composer's own path and resolves with whether the run was ADMITTED (false: it was not sent or the server did
   * not take it, and the notice must stay or come back). */
  onContinue: () => Promise<boolean>;
}) {
  const t = useText();
  const num = useNumber();
  const revision = useApiAuthRevision();
  const cache = useQueryClient();
  const quality = useQualityView(workspaceId);
  // The same read (and cache entry) as the live count under the conversation.
  const review = useQuery({ queryKey: ['designer-review', revision, workspaceId], retry: false,
    queryFn: ({ signal }) => readReview(workspaceId, signal), refetchInterval: current => current.state.data?.self_test ? EVERY_MS : false });
  // RF-21 (review finding 5): the host's own word on the newest self-test's wake. Only a wake that is pending (the designer will be
  // started) or ran says "continues by itself"; while it is pending it is read again at the live count's pace, and never otherwise.
  const autopilot = useQuery({ queryKey: ['designer-autopilot', revision, workspaceId, quality.data?.report?.evaluation_id ?? null], retry: false,
    queryFn: ({ signal }) => readAutopilot(workspaceId, signal),
    refetchInterval: current => current.state.data?.wake === 'pending' ? EVERY_MS : false });
  const pending = autopilot.data?.wake === 'pending';
  const wakes = pending || autopilot.data?.wake === 'woken';
  const [marker, setMarker] = useState<Marker | null>(() => readMarker(workspaceId));
  const save = (next: Marker | null) => {
    setMarker(next);
    try { if (next) localStorage.setItem(keyOf(workspaceId), JSON.stringify(next)); else localStorage.removeItem(keyOf(workspaceId)); } catch { /* private window */ }
  };
  // Another tab of the same browser marks the notice done when its press sends: this tab follows, so a second press cannot send a second hand-off.
  useEffect(() => {
    const follow = (event: StorageEvent) => { if (event.key === keyOf(workspaceId) || event.key === null) setMarker(readMarker(workspaceId)); };
    window.addEventListener('storage', follow);
    return () => window.removeEventListener('storage', follow);
  }, [workspaceId]);
  // The "sending" note ends by itself: redraw when it expires, so a notice hidden by a press that never finished comes back without any event.
  const [, redraw] = useState(0);
  useEffect(() => {
    if (!marker?.sending) return;
    const left = marker.sending + SENDING_MS - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => redraw(count => count + 1), left + 50);
    return () => clearTimeout(timer);
  }, [marker?.sending]);
  const running = Boolean(review.data?.self_test);
  const wasRunning = useRef(false);
  const report = quality.data?.report;
  const finished = report ?? null;   // every stored report is a finished self-test, with or without cases that have no result
  // cases with no verdict (a limit stopped them, or the checker could not judge them), counted as the header and the report count them
  // (gradedCounts.ts): "4 of 4 graded tests passed, 13 not graded", never the stopped cases alone ("9 could not be graded")
  const counts = finished ? gradedCounts(finished.totals.passed, finished.totals.of, finished.totals.failed) : null;
  const gaps = counts?.notGraded ?? 0;

  useEffect(() => {
    if (running) {
      wasRunning.current = true;
      if (latestRunId && !(marker && marker.evaluation === null && marker.run === latestRunId)) save({ evaluation: null, run: latestRunId, done: false });
    } else if (wasRunning.current) { wasRunning.current = false; void quality.refetch(); }   // the count ended: read the report now
  }, [running, latestRunId]);   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!finished || !latestRunId || marker?.evaluation === finished.evaluation_id) return;
    const when = Date.parse(finished.current.completed_at ?? '');
    const fresh = Number.isFinite(when) && Date.now() - when <= FRESH_MS;
    if (marker && marker.evaluation === null && marker.run === latestRunId) {
      // Seen running, and that run is still the latest: the report is newer than the designer's last message.
      save({ evaluation: finished.evaluation_id, run: latestRunId, done: false });
    } else if (fresh) save({ evaluation: finished.evaluation_id, run: latestRunId, done: false });
    // seen running but a newer designer run came before the report was keyed: no turn was offered the report, so only an old one is dropped
    else if (marker && marker.evaluation === null) save(null);
  }, [finished?.evaluation_id, latestRunId, marker]);   // eslint-disable-line react-hooks/exhaustive-deps

  /** A press writes to the record only while its own "sending" stamp is still there: a late failure or success never overwrites another tab's answer. */
  const writeIfMine = (stamp: number, next: Marker) => {
    const stored = readMarker(workspaceId);
    if (stored && stored.sending === stamp) save(next); else setMarker(stored);
  };
  async function press(current: Marker) {
    // Another tab may have pressed a moment ago (done, or its hand-off still on the way): nothing is sent twice.
    const stored = readMarker(workspaceId);
    if (stored && stored.evaluation === current.evaluation && (stored.done || inFlight(stored))) { setMarker(stored); return; }
    const pressed: Marker = { evaluation: current.evaluation, run: current.run, done: false };
    const stamp = Date.now();
    // The press puts a "sending" note in the record at once, so other tabs hide the notice; "done" is written only when the host has ADMITTED
    // the run, or when the conversation shows the designer was already spoken to. A failed or abandoned send takes the note away.
    save({ ...pressed, sending: stamp });
    try {
      // Right before sending, read the conversation again: a latest run other than the one this notice is keyed to means this tab (whose
      // answer was lost), another tab, or another device already talked to the designer. Then it is done and nothing is sent (I7).
      const now = await designerClient.history(workspaceId);
      if (now.latestRunId !== null && now.latestRunId !== current.run) {
        writeIfMine(stamp, { ...pressed, done: true });
        // This page's own copy of the conversation is stale (that is how the notice was still offered): read it again so the newer message shows now.
        void cache.invalidateQueries({ queryKey: ['designer-history', revision, workspaceId] });
        return;
      }
      writeIfMine(stamp, (await onContinue()) ? { ...pressed, done: true } : pressed);
    } catch { writeIfMine(stamp, pressed); }
  }
  const shown = idle && !running && finished !== null && marker !== null && marker.evaluation === finished.evaluation_id && !marker.done
    && !inFlight(marker) && marker.run === latestRunId;
  // RF-21: while the designer's own turn is expected, read the conversation again at the live count's pace; it ends when that turn appears
  useEffect(() => {
    if (!shown || !pending) return;
    const timer = setInterval(() => { void cache.invalidateQueries({ queryKey: ['designer-history', revision, workspaceId] }); }, EVERY_MS);
    return () => clearInterval(timer);
  }, [shown, pending, cache, revision, workspaceId]);
  if (!shown || !finished || !marker) return null;
  // a test that graded none of its answers is never "0 of N passed": why, in the words every place uses (testWords.ts)
  const nothingGraded = ungradedOf({ passed: finished.totals.passed, of: finished.totals.of, failed: finished.totals.failed,
    untested: finished.untested?.length ?? 0, stopped: finished.totals.incomplete });
  const stop = finished.incomplete ? stopWords(finished.incomplete_reason) : null;
  return <div className="selftest-notice" role="status">
    <p>{nothingGraded ? (words => t(words.key as MessageKey, { n: num(words.vars.n) }))(ungradedWords(nothingGraded, finished.totals.of, 'notice'))
      : wakes && gaps === 0 ? t('studio.selfTestAutopilot', { passed: num(finished.totals.passed), total: num(finished.totals.of) })
      : gaps > 0
      ? t('studio.selfTestDoneGaps', { passed: num(counts!.passed), graded: num(counts!.graded), n: num(gaps) })
      : t('studio.selfTestDone', { passed: num(finished.totals.passed), total: num(finished.totals.of) })}</p>
    {/* why it stopped, when the person would not guess it: the one sentence the header and the Quality tab say (testWords.ts) */}
    {stop && <p data-stop={finished.incomplete_reason}>{sentence(t(stop.key as MessageKey))}</p>}
    <Button variant={wakes ? 'secondary' : 'primary'} onClick={() => void press(marker)}>{t('studio.selfTestContinue')}</Button>
    {gaps > 0 && quality.data && !reportOffersRerun(review.data, quality.data.self_test) && <RerunSelfTest workspaceId={workspaceId} view={quality.data} variant="secondary" />}
  </div>;
}

/** A clause of a longer line ("the checker's model provider declined …") said on its own: a capital and a full stop. */
const sentence = (text: string) => text ? text.charAt(0).toUpperCase() + text.slice(1).replace(/[.。]?$/, '.') : text;
