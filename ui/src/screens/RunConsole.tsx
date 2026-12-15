import { ArrowUp, Bot, Paperclip, RotateCcw } from 'lucide-react';
import { FeedbackFlag } from '../components/FeedbackFlag';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { kernelRunClient } from '../api/kernelRunClient';
import { keepSending, recallSending, recallSent, rememberSent } from '../api/sentMemory';
import { ApiFixError, getApiAuthRevision, SessionBusyError } from '../api/client';
import type { RunResult, StartBody } from '../api/generated';
import { QuestionRun } from '../components/QuestionRun';
import { NativeApprovals } from '../components/NativeApprovals';
import { KeptTrace, RunActivity, type FinishedTrace } from '../components/RunActivity';
import { SourceChips } from '../components/AnswerTrace';
import type { ReactNode } from 'react';
import { useKernelRun } from '../hooks/useKernelRun';
import { useRunCursor } from '../hooks/useRunCursor';
import { Button, Card, EmptyState, ErrorState, Loader } from '../components/ui/primitives';
import { StreamingMarkdown } from '../components/ui/StreamingMarkdown';
import { runOutcome } from "../runOutcome";
import { AttachmentComposer, useAttachmentComposer } from '../components/AttachmentComposer';
import { sentFileNames } from '../components/sentFiles';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useText } from '../i18n';
import { useHostText } from '../components/hostPhrases';
import { failureCause, failureNext, fixedInModels, MODELS_SETTINGS_PATH, statusWords } from '../components/runWords';
import { RunOutcomeNotice } from '../components/RunOutcomeNotice';
import { isAuthFailure } from '../components/SignInNeeded';
import { keptWorkInput, requiredWork, SwitchToWork, type WorkControls } from '../components/SwitchToWork';
import { SavedBadge } from '../components/SavedBadge';
import { keepTrace, keptTrace } from './keptTraces';
import './RunConsole.css';

const EXAMPLES_SHOWN = 3;

/** 05.13: only the owned workspace route can start its server-pinned agent.
 * Old agent links resolve through the principal's native workspace listing. */
export function RunConsole({ embedded = false, starters, intro }: { embedded?: boolean; starters?: readonly string[]; intro?: ReactNode }) {
  const { id = '' } = useParams();
  const t = useText();
  const authRevision = useApiAuthRevision();
  const location = useLocation();
  const navigate = useNavigate();
  const canonical = location.pathname.startsWith('/workspaces/');
  const binding = useQuery({ queryKey: ['native-agent-workspace', id], enabled: !canonical, retry: false,
    queryFn: ({ signal }) => kernelRunClient.workspaces(signal) });
  const workspaceId = canonical ? id : binding.data?.workspaces.find(row => row.client_agent_id === id)?.workspace_id;
  useEffect(() => {
    if (!canonical && typeof workspaceId === 'string') {
      navigate({ pathname: `/workspaces/${encodeURIComponent(workspaceId)}/try`, search: location.search }, { replace: true });
    }
  }, [canonical, workspaceId, location.search, navigate]);
  if (!canonical) return binding.isLoading ? <Loader label={t('console.finding')} />
    : <ErrorState title={t('console.unavailable')} description={t('console.openText')} />;
  return <WorkspaceConsole key={JSON.stringify([id, authRevision])} workspaceId={id} authRevision={authRevision} embedded={embedded} starters={starters} intro={intro} />;
}

function WorkspaceConsole({ workspaceId, authRevision, embedded, starters = [], intro }: { workspaceId: string; authRevision: number; embedded: boolean; starters?: readonly string[]; intro?: ReactNode }) {
  const t = useText();
  const host = useHostText();
  const workspace = useQuery({ queryKey: ['native-run-workspace', authRevision, workspaceId], retry: false,
    queryFn: ({ signal }) => kernelRunClient.workspace(workspaceId, signal) });
  const attachments = useAttachmentComposer(`agent:${workspaceId}`, authRevision, workspace.isSuccess);
  const [search, setSearch] = useSearchParams();
  const location = useLocation();
  const setRunCursor = useRunCursor();
  const cursorParam = embedded ? 'try_run' : 'run';
  const runId = search.get('try_run') || (!embedded || location.pathname.endsWith('/try') ? search.get('run') : null);
  const [text, setText] = useState('');
  const [submitted, setSubmitted] = useState<{ runId: string; text: string; files: string[] }>({ runId: '', text: '', files: [] });
  const [priorTurns, setPriorTurns] = useState<{ id: string; question: string; answer: string; files: string[] }[]>([]);
  const lastCompleted = useRef<{ id: string; question: string; answer: string; files: string[] } | null>(null);
  // The conversation follows its end while the person is there (as the designer's does): a new answer, its trace and "Reset chat" come
  // into view above the message box; a person who scrolled up to read is left where they are.
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!box) return;
    let atEnd = true;
    const onScroll = () => { atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 48; };
    box.addEventListener('scroll', onScroll, { passive: true });
    const follow = () => { if (atEnd && box.scrollHeight > box.clientHeight) box.scrollTop = box.scrollHeight; };
    const grown = new MutationObserver(follow);
    grown.observe(box, { childList: true, subtree: true, characterData: true });
    // The area itself gets shorter with nothing new in it: on a phone the keyboard opens, the bottom bar returns when the message box is
    // left, or the page header grows after the answer. Its end stays in view for a person who was at the end (no scroll event comes then).
    const resized = typeof ResizeObserver === 'function' ? new ResizeObserver(follow) : null;
    resized?.observe(box);
    return () => { box.removeEventListener('scroll', onScroll); grown.disconnect(); resized?.disconnect(); };
  }, [box]);
  // The names of the files each message carried (by its request key), shown under it once sent, as the public chat page does
  const fileNames = useRef(new Map<string, string[]>());
  const sentFiles = runId && submitted.runId === runId ? submitted.files : [];
  // D9: shown at once, and again after a reload while the run works. Bound to the run that took it: never drawn for another run on screen.
  const sentText = runId ? (submitted.runId === runId && submitted.text) || recallSent(runId) : '';
  const [error, setError] = useState('');
  // A start the host refused by a named reason (409 `detail.code`: the agent's own key is missing, or its model settings cannot run
  // here): nothing was admitted or sent, so it is said in words with a link to Models & Providers, not as an uncertain send to retry.
  const [refusedFor, setRefusedFor] = useState('');
  const [busy, setBusy] = useState(false);
  const [workStarting, setWorkStarting] = useState(false);
  const workStartingRef = useRef(false);
  const workBusy = (value: boolean) => { workStartingRef.current = value; setWorkStarting(value); };
  const [terminalRun, setTerminalRun] = useState('');
  const [turnStatus, setTurnStatus] = useState('');
  useEffect(() => { setTurnStatus(''); }, [runId]);
  const [queued, setQueued] = useState<{ body: StartBody; attachmentIds: string[]; origin?: 'explicit-work' }[]>([]);
  const inFlight = useRef(false);
  const attempt = useRef<StartBody | null>(null);
  const attemptAttachmentIds = useRef<string[]>([]);
  const attemptOrigin = useRef<'explicit-work' | undefined>();
  const alive = useRef(true);
  const currentRun = useRef(runId); currentRun.current = runId;
  const composer = useRef<HTMLTextAreaElement>(null);
  const [moreExamples, setMoreExamples] = useState(false);
  // L1, L2 (slice 4): the question on its way (sent, the host has not answered yet, or a reload in between): shown as the person's
  // message until its run takes over, never replaced by the starter questions, and never put back in the box as if unsent.
  const [onItsWay, setOnItsWay] = useState('');
  const [onItsWayFiles, setOnItsWayFiles] = useState<string[]>([]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function transmit(body: StartBody, ids: string[], origin?: 'explicit-work') {
    if (inFlight.current || (workStartingRef.current && origin !== 'explicit-work')) return;
    attempt.current = body;
    attemptAttachmentIds.current = ids;
    attemptOrigin.current = origin;
    keepSending(workspaceId, { body, origin });   //  (3): kept until the host takes it, so a reload sends it again
    // shown once, as the person's message on its way; the box is free for the next one (a failed send keeps it for Retry below)
    if (origin !== 'explicit-work') {
      setOnItsWay(body.input); setOnItsWayFiles(fileNames.current.get(body.request_key) ?? []);
      setText(value => value === body.input ? '' : value);
    }
    inFlight.current = true; setBusy(true); setError(''); setRefusedFor('');
    const current = () => alive.current && authRevision === getApiAuthRevision();
    const ownsRequest = () => current() && currentRun.current === runId;
    let definitelyRefused = false;
    try {
      const next = await kernelRunClient.start(workspaceId, body);
      if (!current()) return;
      attachments.consume(ids);
      if (recallSending(workspaceId)?.body.request_key === body.request_key) keepSending(workspaceId, null);
      if (lastCompleted.current && lastCompleted.current.id !== next.run_id) {
        const finished = lastCompleted.current;
        setPriorTurns(items => items.some(item => item.id === finished.id) ? items : [...items, finished]);
        lastCompleted.current = null;
      }
      setSubmitted({ runId: next.run_id, text: body.input, files: fileNames.current.get(body.request_key) ?? [] });
      setOnItsWay('');
      rememberSent(next.run_id, body.input);
      if (origin !== 'explicit-work') setText(current => current === body.input ? '' : current);
      attempt.current = null;
      setQueued(entries => entries.filter(entry => entry.body.request_key !== body.request_key));
      setTerminalRun('');
      setRunCursor(embedded ? 'try_run' : 'run', next.run_id);
    } catch (reason) {
      if (!current()) return;
      if (reason instanceof SessionBusyError) {
        definitelyRefused = true;
        // A typed refusal admits nothing. Preserve its exact request, then verify
        // the named run through the host's owned workspace/session read before
        // following it. Other failures retain the uncertain-attempt retry path.
        setQueued(entries => entries.some(entry => entry.body.request_key === body.request_key)
          ? entries : [...entries, { body, attachmentIds: ids, origin }]);
        if (origin !== 'explicit-work') setText(value => value === body.input ? '' : value);
        attachments.consume(ids);
        if (!ownsRequest()) return;
        setTerminalRun('');
        try {
          const active = await kernelRunClient.result(workspaceId, reason.conflict.active_run_id);
          if (!ownsRequest()) return;
          if (active.run_id !== reason.conflict.active_run_id) throw new Error('The current run could not be verified.');
          attempt.current = null;
          setRunCursor(embedded ? 'try_run' : 'run', active.run_id);
        } catch (failure) {
          if (ownsRequest()) setError(failure instanceof Error ? failure.message : t('console.verifyFailed'));
        }
      } else if (reason instanceof ApiFixError && reason.status === 409 && fixedInModels(reason.code)) {
        // Refused before anything was admitted: not kept for a resend on reload; the message goes back in the box for after the fix.
        definitelyRefused = true;
        keepSending(workspaceId, null);
        attempt.current = null;
        setOnItsWay('');
        if (origin !== 'explicit-work') setText(value => value || body.input);
        setRefusedFor(reason.code ?? '');
      } else setError(isAuthFailure(reason) ? t('auth.midSession') : reason instanceof Error ? reason.message : t('console.sendFailed'));
    } finally {
      inFlight.current = false;
      // Release only this obsolete, definitely refused attempt. Its exact queued
      // input remains subject to the current run's canonical terminal gate.
      if (definitelyRefused && current() && !ownsRequest() && attempt.current === body) {
        attempt.current = null; setQueued(entries => [...entries]);
      }
      if (alive.current) setBusy(false);
    }
  }
  /** M4: "send the same message again" after a failed turn: the message just submitted, with a new request key. */
  function retryFailed() {
    if (inFlight.current || attempt.current || workStartingRef.current || queued.length > 0 || !workspace.data || !sentText.trim()) return;
    void transmit({ input: sentText, request_key: crypto.randomUUID() }, [], undefined);
  }
  function send() {
    if (inFlight.current || workStartingRef.current || attachments.uploading || !workspace.data || (!attempt.current && !text.trim())) return;
    // Ported from hermes-agent@0a374d167 hermes_cli/subcommands/peer.py:_peer_run:
    // generate once, then retain the exact request for an uncertain POST retry.
    const { refs, ids } = attachments.snapshot();
    if (!attempt.current) { attemptAttachmentIds.current = ids; attemptOrigin.current = undefined; }
    // "Interrupted: resume, or send new input": the message typed while the run is interrupted supersedes it (see Studio.tsx).
    const interrupted = turnStatus === 'interrupted';
    const body = attempt.current ?? { input: text, request_key: crypto.randomUUID(), ...(refs.length ? { attachment_refs: refs } : {}),
      ...(interrupted ? { supersede: true } : {}) };
    if (!fileNames.current.has(body.request_key)) fileNames.current.set(body.request_key, sentFileNames(attachments.entries, ids));
    if (!attempt.current && runId && terminalRun !== runId && !interrupted) {
      setQueued(entries => [...entries, { body, attachmentIds: ids }]); setText(''); attachments.consume(ids);
    } else void transmit(body, attemptAttachmentIds.current, attemptOrigin.current);
  }
  //  (3): a reload while a message was being sent: it is still in this tab, so it is sent again, exactly (same request key), once
  // the workspace is read. The host answers a key it already took with that run; the box shows the message until then.
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current || !workspace.isSuccess) return;
    resumed.current = true;
    const kept = recallSending(workspaceId);
    if (!kept) return;
    void transmit(kept.body, [], kept.origin);
  }, [workspace.isSuccess]);
  useEffect(() => {
    // Ported from hermes-agent@0a374d167
    // apps/desktop/src/app/chat/composer/hooks/use-composer-queue.ts:runDrain,
    // with changes: retain exact input/key/attachments until acknowledged (I10).
    if (!workStarting && workspace.isSuccess && queued[0] && terminalRun === runId && !error && !attempt.current)
      void transmit(queued[0].body, queued[0].attachmentIds, queued[0].origin);
  }, [queued, terminalRun, runId, error, workspace.isSuccess, workStarting]);
  function observed(result: RunResult) {
    if (result.run_id === runId) setTurnStatus(result.status);
    if (result.run_id === runId && runOutcome(result.status).terminal) {
      setTerminalRun(result.run_id);
      const out = runOutcome(result.status, { output: result.output, partial: result.partial, reason: result.limit_reason,
        unresolvedOperations: result.unresolved_operations, source: 'result_get' });
      if (result.status === 'completed' && typeof out.content === 'string' && sentText) {
        lastCompleted.current = { id: result.run_id, question: sentText, answer: out.content, files: sentFiles };
      }
    }
  }
  function resetChat() {
    if (busy || workStarting || (runId && terminalRun !== runId && turnStatus !== 'interrupted')) return;
    setPriorTurns([]);
    lastCompleted.current = null;
    setSubmitted({ runId: '', text: '', files: [] });
    setOnItsWay('');
    setError('');
    setSearch(current => { const next = new URLSearchParams(current); next.delete(cursorParam); if (embedded) next.delete('try_run'); return next; }, { replace: true });
    composer.current?.focus();
  }
  const sessionId = `agent:${workspaceId}`;
  const canStartWork = () => alive.current && authRevision === getApiAuthRevision() && currentRun.current === runId
    && workspace.isSuccess && !inFlight.current && !attempt.current && queued.length === 0 && !attachments.uploading;
  const work: WorkControls = {
    disabled: busy || workStarting || !workspace.isSuccess || Boolean(attempt.current) || queued.length > 0 || attachments.uploading,
    canStart: canStartWork, onBusy: workBusy, auto: embedded,
    onSubmit: async request => {
      if (!canStartWork() || request.sessionId !== sessionId) throw new Error(t('studio.workChanged'));
      await transmit(request.body, [], request.origin);
    },
  };
  // REVIEW.md Phase B review (B6): on the Agent page's Try tab the console is a column, header | scroll area | message box. What is above
  // the conversation (heading, sample data, feedback settings: `intro`) is the first thing in the scroll area, so the message box is at the
  // bottom of the screen at first load, whatever the intro holds. Without `intro` a state is shown as it always was.
  const frame = (body: ReactNode) => intro ? <section className="native-console" aria-label="Agent conversation"><div className="native-console-scroll">{intro}{body}</div></section> : body;
  if (workspace.isLoading) return frame(<Loader label={t('console.loading')} />);
  if (workspace.isError) return frame(<ErrorState title={t('console.unavailable')} description={t('console.workspaceFailed')}>
    <Button onClick={() => void workspace.refetch()}>{t('console.retryLoading')}</Button></ErrorState>);
  if (typeof workspace.data?.client_agent_id !== 'string' || !workspace.data.client_agent_id.trim()) {
    return frame(<EmptyState icon={Bot} title={t('console.notBuiltTitle')} description={t('console.notBuilt')} />);
  }
  // REVIEW.md Phase B, B6: three example questions are shown as compact chips, the rest behind "More examples".
  const examples = Array.from(new Set([t('console.starterDefault'), ...starters]));
  const name = [workspace.data?.name, workspace.data?.title].find(value => typeof value === 'string' && value.trim());
  return <section className="native-console" aria-label="Agent conversation">
    <div className="native-console-scroll" ref={setBox}>
    {intro}
    {!embedded && <header className="native-console-header"><h1 dir="auto">{typeof name === 'string' ? name : t('console.yourAgent')}</h1>
      <Link to={`/workspaces/${encodeURIComponent(workspaceId)}/operate`}>{t('console.manage')}</Link></header>}
    <div className="native-console-turns">
      {priorTurns.map(turn => <div key={turn.id} className="native-prior-turn">
        <Card aria-label="Your message"><StreamingMarkdown text={turn.question} /><SentFiles names={turn.files} /></Card>
        <Card aria-label="Agent response"><StreamingMarkdown text={turn.answer} />{keptTrace(turn.id) && <KeptTrace trace={keptTrace(turn.id)!} />}</Card>
      </div>)}
      {(typeof location.state?.questionReply === 'string' || sentText) && <Card aria-label="Your message">
        <StreamingMarkdown text={typeof location.state?.questionReply === 'string' ? location.state.questionReply : sentText} />
        {typeof location.state?.questionReply !== 'string' && <SentFiles names={sentFiles} />}</Card>}
      {onItsWay && !sentText && <Card aria-label="Your message" aria-busy="true"><StreamingMarkdown text={onItsWay} /><SentFiles names={onItsWayFiles} />
        <p role="status" className="ui-secondary">{busy ? t('console.sending') : t('console.notSentYet')}</p></Card>}
      {!runId && !onItsWay && priorTurns.length === 0 && <div aria-label="Starter questions" className="native-starters">
        <p className="native-starters-title">{t('console.startersTitle')}</p>{examples.slice(0, moreExamples ? examples.length : EXAMPLES_SHOWN).map(question =>
        <Button key={question} dir="auto" onClick={() => { setText(question); composer.current?.focus(); }}>{question}</Button>)}
        {examples.length > EXAMPLES_SHOWN && <Button variant="quiet" aria-expanded={moreExamples} onClick={() => setMoreExamples(value => !value)}>
          {moreExamples ? t('try.fewerExamples') : t('try.moreExamples')}</Button>}</div>}
      {runId && <NativeTurn key={runId} workspaceId={workspaceId} runId={runId} onResult={observed} onTrace={trace => keepTrace(runId, trace)} runParameter={embedded ? 'try_run' : 'run'} onRequestChanges={note => {
        setText(current => note || current); composer.current?.focus();
      }} sessionId={sessionId} authRevision={authRevision} work={work} onTryAgain={sentText.trim() ? retryFailed : undefined} />}
      {(Boolean(runId && terminalRun === runId) || priorTurns.length > 0) && !busy && <div className="native-console-reset">
        <Button variant="quiet" onClick={resetChat}><RotateCcw aria-hidden="true" />{t('console.resetChat')}</Button>
      </div>}
    </div>
    {queued.length > 0 && <ul aria-label="Queued messages">{queued.map(entry => <li key={entry.body.request_key}>
      <p>{t('studio.queued')}</p><StreamingMarkdown text={entry.body.input} /></li>)}</ul>}
    {refusedFor && <div className="run-notice" role="alert">
      <p>{failureCause(t, null, refusedFor)}</p><p>{failureNext(t, null, refusedFor)}</p>
      <Link className="ui-button ui-button--primary" to={MODELS_SETTINGS_PATH}>{t('run.failed.openModels')}</Link></div>}
    {error && <ErrorState title={t('studio.notConfirmed')} description={host.phrase(error)}>
      <p>{t('console.retryNote')}</p>
      <Button disabled={busy} onClick={() => void send()}>{t('studio.retrySend')}</Button></ErrorState>}
    <AttachmentComposer state={attachments} disabled={busy || workStarting || !workspace.isSuccess} />
    </div>
    <form className="native-console-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
      <label htmlFor="agent-message">{t('console.messageLabel')}</label>
      <textarea ref={composer} id="agent-message" placeholder={t('console.tryPlaceholder')} value={text} onChange={event => setText(event.target.value)} onPaste={attachments.onPaste} disabled={busy}
        onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send(); } }} />
      {/* A tap on Send keeps the focus in the box (the keyboard stays, the bottom bar stays hidden), so nothing moves under the finger. */}
      <Button type="submit" variant="primary" onMouseDown={event => event.preventDefault()} disabled={busy || workStarting || attachments.uploading || (!attempt.current && !text.trim())}><ArrowUp aria-hidden="true" />{t('studio.send')}</Button>
    </form>
  </section>;
}

function NativeTurn({ workspaceId, runId, onRequestChanges, runParameter, onResult, onTrace, sessionId, authRevision, work, onTryAgain }: {
  workspaceId: string; runId: string; onRequestChanges: (note: string) => void; runParameter: string;
  sessionId: string; authRevision: number; work: WorkControls; onTryAgain?: () => void;
  onResult: (result: RunResult) => void; onTrace?: (trace: FinishedTrace) => void;
}) {
  const t = useText();
  const host = useHostText();
  const view = useKernelRun(workspaceId, runId);
  const callback = useRef(onResult); callback.current = onResult;
  useEffect(() => { if (view.result) callback.current(view.result); }, [view.result]);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const [traceSlot, setTraceSlot] = useState<HTMLDivElement | null>(null);
  // What another console of this tab saw of this answer's end before this one opened it (the preview's, when this is the Try page).
  const [carried] = useState(() => keptTrace(runId));
  const stopInFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function stop() {
    if (stopInFlight.current) return;
    stopInFlight.current = true; setStopping(true); setStopError('');
    try { await kernelRunClient.cancel(runId); if (alive.current) view.refresh(); }
    catch (reason) { if (alive.current) { setStopping(false); setStopError(reason instanceof Error ? reason.message : t('run.stopUnconfirmedShort')); } }
    finally { stopInFlight.current = false; }
  }
  const data = view.result;
  if (view.loading) return <Loader label={t('console.loadingTurn')} />;
  if (!data) return <ErrorState title={t('console.turnUnavailable')} description={view.error ? host.phrase(view.error) : t('console.turnUnavailableText')}>
    <Button onClick={view.retry}>{t('console.retryLoading')}</Button></ErrorState>;
  const outcome = runOutcome(data.status, { output: data.output, partial: data.partial,
    reason: data.limit_reason, unresolvedOperations: data.unresolved_operations, source: 'result_get' });
  const questions = data.status === 'completed' && data.output !== null && typeof data.output === 'object' && 'questions' in data.output;
  const original = keptWorkInput(data, sessionId);
  const capability = requiredWork(data);
  // M1: an open approval card means the run is waiting for it, whatever the saved status last said.
  const asking = !outcome.terminal && data.pending_approvals.length > 0;
  // M5: an interrupted run is not working (no timer, no Stop); it offers Resume.
  const idle = data.status === 'interrupted';
  const cited = data.status === 'completed' && typeof outcome.content === 'string' ? data.citations : null;
  const kept = data.status === 'completed' && carried ? carried : null;
  return <Card aria-label="Agent response" data-status={data.status}>
    {/* Live, the steps stream in above the answer; once the turn is over they become "How it answered" under it (traceSlot). */}
    {/* A completed answer that used no tools still gets its trace when the page saw it end ("used no tools", its time, its sources). */}
    {!idle && !kept && (!outcome.terminal || view.tools.length > 0 || (data.status === 'completed' && view.noTools)) && <RunActivity tools={view.tools} status={data.status}
      connected={view.connection === 'open'} checking={view.checking} waiting={asking} headStartMs={view.headStartMs}
      traceSlot={traceSlot} sourceCount={cited?.length} noTools={view.noTools} onTrace={onTrace} />}
    {(outcome.terminal || !['admitted', 'running', 'waiting_approval'].includes(data.status))
      && <p role="status"><span>{statusWords(t, data.status, data.limit_reason, outcome.text)}</span> {outcome.saved && <SavedBadge status={data.status} />}</p>}
    <RunOutcomeNotice runId={runId} status={data.status} failure={view.failure} reason={view.failureReason} limit={data.limit_reason} onTryAgain={onTryAgain} onResumed={view.retry} />
    {view.error && <ErrorState title={t('studio.savedUnavailable')} description={host.phrase(view.error)}>
      <Button onClick={view.refresh}>{t('console.retryLoading')}</Button></ErrorState>}
    {view.connection === 'lost' && !outcome.terminal && !idle && <ErrorState title={t('studio.connectionLost')} description={t('studio.connectionLostText')}>
      <Button onClick={view.retry}>{t('studio.retryConnection')}</Button></ErrorState>}
    <NativeApprovals runId={runId} approvalIds={data.pending_approvals} onRefresh={view.refresh} onRequestChanges={onRequestChanges} />
    {original && capability && !view.error && <SwitchToWork key={runId} {...work}
      original={original} capability={capability} workspaceId={workspaceId} authRevision={authRevision} />}
    {questions ? <><QuestionRun initialRunId={runId} embedded runParameter={runParameter} /><div ref={setTraceSlot} />{kept && <KeptTrace trace={kept} />}</> : <>
      {view.text && !outcome.terminal && <StreamingMarkdown text={view.text} />}
      {typeof outcome.content === 'string' && <StreamingMarkdown text={outcome.content} />}
      <SourceChips sources={cited} label={t('console.sources')} />
      <div ref={setTraceSlot} />
      {kept && <KeptTrace trace={kept} />}
      {!capability && outcome.content !== null && typeof outcome.content !== 'string' && <pre>{JSON.stringify(outcome.content, null, 2)}</pre>}
      {data.status === 'completed' && <FeedbackFlag runId={runId} />}
    </>}
    {data.unresolved_operations.length > 0 && <p>{t('run.reviewNeeded')}</p>}
    {!outcome.terminal && !idle && <Button variant="danger" disabled={stopping || view.stopping} onClick={() => void stop()}>{stopping || view.stopping ? t('run.stopping') : t('run.stop')}</Button>}
    {stopError && <ErrorState title={t('run.stopNotConfirmedTitle')} description={stopError} />}
  </Card>;
}

/** The files a sent message carried, under it (the public chat page's list: a paperclip and each name in its own direction). */
function SentFiles({ names }: { names: readonly string[] }) {
  if (names.length === 0) return null;
  return <ul className="sent-files" aria-label="Attached files">{names.map((name, at) =>
    <li key={`${at}:${name}`} className="sent-file"><Paperclip aria-hidden="true" strokeWidth={1.75} /><bdi dir="auto">{name}</bdi></li>)}</ul>;
}
