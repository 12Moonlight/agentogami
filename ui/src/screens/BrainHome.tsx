import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueries, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { ModelsSetupCard } from '../components/ModelsSetupCard';
import { ArrowUpRight, BarChart3, Bot, Paperclip, Plug } from 'lucide-react';
import { AgentAvatar, BrandMark } from '@agentogami/brand';
import { ApiFixError, getApiAuthRevision, retryTransportOnce, SessionBusyError } from '../api/client';
import { homeClient } from '../api/homeClient';
import { readNext } from '../api/nextClient';
import { homeConversationClient } from '../api/homeConversationClient';
import { questionAnswer, type DesignerHistory, type DesignerMessage, type StartBuildCard } from '../api/designerClient';
import { kernelRunClient } from '../api/kernelRunClient';
import { recallSent, rememberSent } from '../api/sentMemory';
import { carriedDraft, carryDraft, dropCarriedDraft } from '../api/signInDraft';
import type { AgentHome, HomeStartBody, QuestionAnswer, WorkspaceRunResult } from '../api/generated';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { shownAgentName } from '../hooks/agentName';
import { useDockHeight } from '../hooks/useDockHeight';
import { useAuth, useReadsAllowed } from '../hooks/useAuth';
import { useBillingOn, useBillingStatus } from '../hooks/useBilling';
import { whole } from '../components/billingFormat';
import { ConnectPanel } from '../components/ConnectPanel';
import { money } from '../components/money';
import { isAuthFailure, SignInNeeded, SignInToSend } from '../components/SignInNeeded';
import { useKernelRun } from '../hooks/useKernelRun';
import { runOutcome } from '../runOutcome';
import { statusWords } from '../components/runWords';
import { unsavedText } from '../components/liveText';
import { BrainActionCards } from '../brain/BrainActionCards';
import { talkPath, useStartBuild, type StartBuild } from '../brain/useStartBuild';
import { RunActivity } from '../components/RunActivity';
import { RunOutcomeNotice } from '../components/RunOutcomeNotice';
import { StreamingMarkdown } from '../components/ui/StreamingMarkdown';
import { choiceLabel } from '../components/TerminalQuestions';
import { SavedBadge } from '../components/SavedBadge';
import { Badge, Button, Card, EmptyState, ErrorState, Loader } from '../components/ui/primitives';
import { AgentHomeCard, homeState } from '../components/AgentHomeCard';
import { useNumber } from '../components/hostPhrases';
import { CopyOffers } from '../components/CopyOffers';
import { useLanguage, useText, type MessageKey } from '../i18n';
import { clearStagedHomeFiles, stageHomeFiles, useStagedHomeFiles } from '../store/stagedHomeFiles';
import { useInboxCount } from './Inbox';
import { HomeDigest } from '../components/HomeDigest';
import { answeredByPaymentDialog } from '../components/paymentRefusal';
import { extensions } from '../extensions';
import '../chat/bidi.css';
import './BrainHome.css';
import { OperatorKeysNotice } from '../components/OperatorKeysNotice';
import { OutOfCreditsNotice } from '../components/OutOfCreditsNotice';

type Attempt = HomeStartBody;
type Peek = 'none' | 'stats' | 'mcp';
const isTerminal = (status: string) => runOutcome(status).terminal;
const REFUSED = [403, 413, 415, 422];
const EXAMPLES = ['faq', 'site', 'woo'] as const;
const homeDockOwners = ['.agent-home'] as const;
const SHOWN_AGENTS = 4;
const BRIEF_CHARS = 2000;

function startingText(t: (key: MessageKey) => string, search: URLSearchParams): string {
  const brief = search.get('brief');
  if (brief && brief.trim()) return brief.slice(0, BRIEF_CHARS);
  const template = search.get('template');
  return template && (EXAMPLES as readonly string[]).includes(template) ? t(`home.template.${template}Text` as MessageKey) : '';
}

type Earlier = { messages: DesignerMessage[]; cursor: string | null; anchor: string | null };
function joinEarlier(held: Earlier, page: DesignerHistory, anchor: string | null): Earlier {
  const ids = new Set(page.messages.map(message => message.id));
  return held.messages.some(message => ids.has(message.id))
    ? { messages: [...held.messages.filter(message => !ids.has(message.id)), ...page.messages], cursor: held.cursor, anchor }
    : { messages: page.messages, cursor: page.earlier, anchor };
}

type HistoryTrailItem = {
  id: string;
  prompt: string;
  answer: string;
  actionCard: { key: string; card: StartBuildCard } | null;
};

/** Groups saved Home transcript messages into concise prompt -> outcome rows for "Recent Brain conversations & created agents". */
function buildHistoryTrail(messages: readonly DesignerMessage[]): HistoryTrailItem[] {
  const groups: HistoryTrailItem[] = [];
  let current: HistoryTrailItem | null = null;
  for (const msg of messages) {
    if (msg.who === 'you' && msg.text.trim()) {
      if (current) groups.push(current);
      current = { id: msg.id, prompt: msg.text.trim(), answer: '', actionCard: null };
    } else if (msg.who === 'designer' && current) {
      if (msg.text && msg.text.trim()) {
        current.answer = current.answer ? `${current.answer}\n\n${msg.text.trim()}` : msg.text.trim();
      }
      const startCard = msg.actions?.find(card => card.kind === 'start_build');
      if (startCard && !current.actionCard) {
        current.actionCard = { key: `${msg.id}:0`, card: startCard };
      }
    }
  }
  if (current) groups.push(current);
  // The same request sent twice (a retry, a second try) is one row: the newest. Two rows would also be two cards that each make an agent.
  const seen = new Set<string>();
  return groups.reverse().filter(item => {
    const same = JSON.stringify([item.prompt, item.actionCard?.card.label ?? '', item.actionCard?.card.brief ?? '']);
    if (seen.has(same)) return false;
    seen.add(same);
    return true;
  }).slice(0, 5);
}

export function BrainHome() {
  const revision = useApiAuthRevision();
  const { ended } = useAuth();
  // A session that ended (the team's owner removed the person, or the host forgot the session) is the plain signed-out page: the
  // sentence of why and the way back in. No message box, no templates and no reads: nothing there could be sent or read until they
  // sign in again. Kept for this tab, so a reload or a typed address shows the same page.
  if (ended) return <section className="agent-home brain-home" aria-label="Agent Home">
    <div className="home-main"><div className="home-signin"><SignInToSend /></div></div>
  </section>;
  return <Home key={revision} revision={revision} />;
}

function Home({ revision }: { revision: number }) {
  const t = useText();
  const num = useNumber();
  const { language } = useLanguage();
  const [search] = useSearchParams();
  const reads = useReadsAllowed();
  const agents = useQuery({ queryKey: ['agent-home', revision], enabled: reads.allowed, queryFn: ({ signal }) => homeClient.read(signal), retry: false });
  const history = useQuery({ queryKey: ['home-transcript', revision], enabled: reads.allowed, retry: retryTransportOnce,
    queryFn: ({ signal }) => homeConversationClient.transcript(signal) });
  const waiting = useInboxCount();
  const billingOn = useBillingOn();
  const billingStatus = useBillingStatus();
  const build = useStartBuild(revision, () => { void agents.refetch(); });
  const stagedFiles = useStagedHomeFiles(revision);
  const filePicker = useRef<HTMLInputElement>(null);

  const [text, setText] = useState(() => carriedDraft('home') ?? startingText(t, search));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<'start' | 'refused' | 'signin' | ''>('');
  const [busyNotice, setBusyNotice] = useState(false);
  const [followed, setFollowed] = useState('');
  const [submitted, setSubmitted] = useState({ runId: '', text: '' });
  const [turnStatus, setTurnStatus] = useState('');
  const [earlier, setEarlier] = useState<Earlier | null>(null);
  const [earlierBusy, setEarlierBusy] = useState(false);
  const [earlierError, setEarlierError] = useState(false);
  const [oldShown, setOldShown] = useState(false);
  const [peek, setPeek] = useState<Peek>('none');
  const [mcpWorkspaceId, setMcpWorkspaceId] = useState('');
  const [expandedTrailId, setExpandedTrailId] = useState<string | null>(null);

  const latestRun = history.data?.latestRunId ?? '';
  const latest = useQuery({ queryKey: ['home-latest-run', revision, latestRun], enabled: Boolean(latestRun) && !followed, retry: false,
    staleTime: Infinity, queryFn: ({ signal }) => homeConversationClient.result('', latestRun, signal) });
  const digest = useQuery({
    queryKey: ['home-digest', revision],
    enabled: agents.isSuccess && (agents.data?.agents.length ?? 0) > 0,
    retry: false,
    staleTime: 30_000,
    queryFn: ({ signal }) => homeClient.digest('this_week', signal),
  });

  const earlierInFlight = useRef(false);
  const inFlight = useRef(false);
  const attempt = useRef<Attempt | null>(null);
  const alive = useRef(true);
  const composer = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  useDockHeight(dock, homeDockOwners);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const { neverSignedIn, ended } = useAuth();
  const signedOut = reads.signedOut || (agents.isError && isAuthFailure(agents.error));
  const signInShown = error === 'signin' || build.problem?.kind === 'signin' || ((neverSignedIn || ended) && signedOut);
  useEffect(() => { if (signInShown || signedOut) carryDraft('home', text); else dropCarriedDraft('home'); }, [signInShown, signedOut, text]);
  useEffect(() => () => { if (getApiAuthRevision() === revision) dropCarriedDraft('home'); }, [revision]);

  const current = () => alive.current && revision === getApiAuthRevision();
  const stillRunning = Boolean(latest.data) && !isTerminal(latest.data!.status) && latest.data!.status !== 'interrupted';
  const runId = followed || (oldShown || stillRunning ? latestRun : '');
  const newest = history.data?.messages ?? [];
  const newestIds = new Set(newest.map(message => message.id));
  const oldHeld = !oldShown;
  const all = earlier ? [...earlier.messages.filter(message => !newestIds.has(message.id)), ...newest] : newest;
  const messages = oldHeld ? all.filter(message => runId !== '' && message.id.startsWith(`${runId}:`)) : all;
  const earlierCursor = oldHeld ? null : earlier ? earlier.cursor : history.data?.earlier ?? null;
  const sentText = runId ? (submitted.runId === runId && submitted.text) || recallSent(`home:${runId}`) : '';
  const pendingSent = sentText && !messages.some(message => message.who === 'you' && message.id.startsWith(`${runId}:`) && message.text === sentText);
  const conversing = messages.length > 0 || Boolean(runId) || sending;
  const oldAvailable = oldHeld && (history.data?.messages.length ?? 0) > messages.length;
  const running = turnStatus !== '' && !isTerminal(turnStatus) && turnStatus !== 'interrupted';
  useEffect(() => { setTurnStatus(''); }, [runId]);

  const newestStart = history.data?.earlier ?? null;
  const anchor = earlier?.anchor;
  useEffect(() => {
    if (anchor === undefined || !newestStart || newestStart === anchor) return;
    const abort = new AbortController();
    homeConversationClient.transcript(abort.signal, newestStart)
      .then(page => { if (!abort.signal.aborted) setEarlier(held => held && joinEarlier(held, page, newestStart)); })
      .catch(() => { if (!abort.signal.aborted) setEarlier(null); });
    return () => abort.abort();
  }, [anchor, newestStart]);

  const scrolledToEnd = useRef(false);
  useEffect(() => {
    if (scrolledToEnd.current || !oldShown || messages.length === 0) return;
    scrolledToEnd.current = true;
    if (window.matchMedia('(max-width: 40rem)').matches) endRef.current?.scrollIntoView({ block: 'end' });
  }, [oldShown, messages.length]);
  useEffect(() => { if (submitted.text) endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [submitted.text, runId]);

  const answered = messages.filter(message => runId !== '' && message.who === 'designer' && message.id.startsWith(`${runId}:`)).length;
  useEffect(() => {
    if (answered === 0 || submitted.runId !== runId) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const frame = requestAnimationFrame(() => endRef.current?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'end' }));
    return () => cancelAnimationFrame(frame);
  }, [answered, runId, submitted.runId]);

  function fill(value: string) { setText(value); composer.current?.focus(); }

  async function showEarlier() {
    if (earlierInFlight.current || !earlierCursor) return;
    earlierInFlight.current = true; setEarlierBusy(true); setEarlierError(false);
    try {
      const page = await homeConversationClient.transcript(undefined, earlierCursor);
      if (!current()) return;
      setEarlier(held => ({ messages: [...page.messages, ...(held?.messages ?? [])], cursor: page.earlier, anchor: held ? held.anchor : newestStart }));
    } catch { if (current()) setEarlierError(true); }
    finally { earlierInFlight.current = false; if (current()) setEarlierBusy(false); }
  }

  async function transmit(request: Attempt) {
    if (inFlight.current) return;
    inFlight.current = true; setSending(true); setError(''); setBusyNotice(false);
    try {
      const admitted = await homeConversationClient.start(request);
      if (!current()) return;
      if (typeof admitted.run_id !== 'string' || !admitted.run_id) throw new Error('Unconfirmed admission');
      attempt.current = null;
      rememberSent(`home:${admitted.run_id}`, request.input);
      setSubmitted({ runId: admitted.run_id, text: request.input });
      setText(value => value === request.input ? '' : value);
      setFollowed(admitted.run_id);
    } catch (reason) {
      if (!current()) return;
      if (reason instanceof SessionBusyError || (reason instanceof ApiFixError && reason.status === 409)) {
        attempt.current = null; setBusyNotice(true);
        if (reason instanceof SessionBusyError) { setFollowed(reason.conflict.active_run_id); setSubmitted({ runId: '', text: '' }); }
      } else if (isAuthFailure(reason)) {
        attempt.current = null; setError('signin');
      } else if (answeredByPaymentDialog(reason)) {
        attempt.current = null;   // refused for good, with the dialog's news: no error line of ours, the draft stays for the next send
      } else if (reason instanceof ApiFixError && REFUSED.includes(reason.status)) {
        attempt.current = null; setError('refused');
      } else setError('start');
    } finally { inFlight.current = false; if (current()) setSending(false); }
  }

  function send(override?: string) {
    if (inFlight.current) return;
    if (attempt.current) { void transmit(attempt.current); return; }
    const input = override ?? text;
    if (!input.trim() || running) return;
    const request: Attempt = { input, request_key: crypto.randomUUID(), ...(turnStatus === 'interrupted' ? { supersede: true } : {}) };
    attempt.current = request;
    void transmit(request);
  }

  function settled(result: WorkspaceRunResult) {
    if (result.run_id !== runId || !isTerminal(result.status)) return;
    setBusyNotice(false); void history.refetch();
  }

  function tryAgain() {
    const said = [...messages].reverse().find(message => message.who === 'you' && message.id.startsWith(`${runId}:`))?.text ?? sentText;
    if (said.trim() && !running) send(said);
  }

  const agentList = agents.data?.agents ?? [];
  const liveList = agentList.filter(item => item.status === 'live');
  const connectCandidates = liveList.length > 0 ? liveList : agentList;
  const chosenMcpAgent = connectCandidates.find(item => item.workspace_id === mcpWorkspaceId) ?? connectCandidates[0] ?? null;

  const trail = useMemo(() => buildHistoryTrail(newest), [newest]);
  const agentNameById = useMemo(
    () => new Map(agentList.map(item => [item.workspace_id, shownAgentName(item.name, t)])),
    [agentList, t],
  );

  // Quick-peek 7-day fleet metrics
  const measured = (digest.data?.agents ?? []).filter(item => item.state === 'measured' && item.numbers);
  const totalChats = measured.reduce((sum, item) => sum + (item.numbers?.conversations ?? 0), 0);
  const withSolved = measured.filter(item => typeof item.solved_percent === 'number' && (item.numbers?.conversations ?? 0) > 0);
  const solvedChats = withSolved.reduce((sum, item) => sum + (item.numbers?.conversations ?? 0), 0);
  const solvedRate = solvedChats > 0
    ? Math.round(withSolved.reduce((sum, item) => sum + (item.solved_percent! * (item.numbers?.conversations ?? 0)), 0) / solvedChats)
    : null;
  let totalMicro = 0;
  let spendCurrency = 'USD';
  for (const ag of agentList) {
    if (ag.spend?.settled && typeof ag.spend.settled.amount === 'number') {
      totalMicro += ag.spend.settled.amount;
      spendCurrency = ag.spend.settled.currency || spendCurrency;
    }
  }

  return <section className="agent-home brain-home" aria-label="Agent Home" data-conversing={conversing || undefined}>
    <div className="home-main">
      <div className="brain-hero-head">
        <AgentAvatar size={conversing ? 40 : 52} label="" />
        <header><h1>{t('home.hero')}</h1>{!conversing && <p className="ui-secondary">{t('homeChat.intro')}</p>}</header>
      </div>

      {signInShown && <div className="home-signin"><SignInToSend /></div>}

      {!signInShown && <ModelsSetupCard />}

      {!signInShown && <OperatorKeysNotice />}

      {!signInShown && <OutOfCreditsNotice />}

      {waiting !== null && waiting > 0 && (
        <p className="home-waiting">
          <span className="home-waiting-dot" aria-hidden="true" />
          <span>{waiting === 1 ? t('home.inboxOne') : t('home.inboxMany', { n: waiting })}</span>
          <Link to="/inbox">{t('home.waiting.open')}</Link>
        </p>
      )}

      {oldAvailable && (
        <Button variant="quiet" className="brain-earlier brain-earlier--fold" onClick={() => setOldShown(true)}>
          {t('homeChat.earlierTalk')}
        </Button>
      )}

      {conversing && <div className="brain-thread" role="log" aria-label={t('homeChat.conversation')}>
        {earlierCursor && <Button variant="quiet" className="brain-earlier" disabled={earlierBusy} aria-busy={earlierBusy || undefined}
          onClick={() => void showEarlier()}>{t('homeChat.earlier')}</Button>}
        {earlierError && <p role="alert" className="brain-hint">{t('homeChat.earlier.failed')}</p>}
        {history.isLoading && <Loader label={t('studio.loadingConversation')} />}
        {history.isError && <ErrorState title={t('studio.conversationUnavailable')} description={t('studio.conversationUnavailableText')}>
          <Button onClick={() => void history.refetch()}>{t('studio.retryConversation')}</Button></ErrorState>}
        {messages.map((message, position) => message.questionCard
          ? <HomeQuestion key={message.id} answer={message.questionCard.answer} open={!message.questionCard.reply} />
          : message.actions ? <BrainActionCards key={message.id} cards={message.actions} messageId={message.id} build={build}
            typed={messages.slice(0, position).reverse().find(earlier => earlier.who === 'you' && earlier.text.trim())?.text.trim() ?? ''} />
          : message.text ? <Message key={message.id} who={message.who} text={message.text} /> : null)}
        {pendingSent && <Message who="you" text={sentText} />}
        {runId && <HomeTurn key={runId} runId={runId} onSettled={settled} onStatus={setTurnStatus} onTryAgain={tryAgain}
          canonicalTexts={messages.filter(message => message.who === 'designer' && message.id.startsWith(`${runId}:`)).map(message => message.text)}
          questionSaved={messages.some(message => message.questionCard && message.id.startsWith(`${runId}:`))} />}
        <div ref={endRef} className="brain-end" />
      </div>}

      {busyNotice && <p className="brain-busy" role="status"><strong>{t('homeChat.busy.title')}</strong> {t('homeChat.busy.text')}</p>}
      {error === 'start' && <ErrorState title={t('home.startUnknown.title')} description={t('home.startUnknown.text')}>
        <Button disabled={sending} onClick={() => send()}>{t('home.retry')}</Button></ErrorState>}
      {error === 'refused' && <ErrorState title={t('homeChat.refused.title')} description={t('homeChat.refused.text')} />}

      <div className="brain-dock" ref={dock}>
        <Card
          className="home-composer"
          aria-label={t('homeChat.label')}
          onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
          onDrop={event => {
            if (!event.dataTransfer.files.length) return;
            event.preventDefault();
            stageHomeFiles(Array.from(event.dataTransfer.files));
          }}
        >
          <form onSubmit={event => { event.preventDefault(); send(); }}>
            <label htmlFor="brain-question">{t('homeChat.label')}</label>
            <div className="beam home-beam" data-state={sending || running ? 'thinking' : undefined}>
              <div className="beam-inner">
                <textarea
                  id="brain-question"
                  ref={composer}
                  value={text}
                  placeholder={t('homeChat.placeholder')}
                  onChange={event => setText(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      send();
                    }
                  }}
                />
                {stagedFiles.length > 0 && (
                  <div className="home-staged-files" role="status">
                    <span>{t('home.attachedReady', { names: stagedFiles.map(file => file.name).join(', ') })}</span>
                    <Button variant="quiet" onClick={() => clearStagedHomeFiles()}>{t('home.attachedClear')}</Button>
                  </div>
                )}
                {!text.trim() && !conversing && (
                  <div className="home-examples" role="group" aria-label={t('home.examples')}>
                    {EXAMPLES.map(name => (
                      <button
                        key={name}
                        type="button"
                        className="home-example"
                        onClick={() => fill(t(`home.template.${name}Text` as MessageKey))}
                      >
                        {t(`home.template.${name}` as MessageKey)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="home-composer-foot">
              <div className="home-composer-tools">
                <input
                  ref={filePicker}
                  type="file"
                  multiple
                  className="home-file-input"
                  onChange={event => {
                    if (event.target.files?.length) stageHomeFiles(Array.from(event.target.files));
                    event.target.value = '';
                  }}
                />
                <button
                  type="button"
                  className="home-peek-pill"
                  onClick={() => filePicker.current?.click()}
                >
                  <Paperclip aria-hidden="true" />
                  <span>{t('home.attach')}</span>
                </button>
                {agents.isSuccess && agentList.length > 0 && <>
                  <button
                    type="button"
                    className="home-peek-pill"
                    aria-pressed={peek === 'stats'}
                    onClick={() => setPeek(currentPeek => currentPeek === 'stats' ? 'none' : 'stats')}
                  >
                    <BarChart3 aria-hidden="true" />
                    <span>{t('home.peek.stats')}</span>
                  </button>
                  {connectCandidates.length > 0 && (
                    <button
                      type="button"
                      className="home-peek-pill"
                      aria-pressed={peek === 'mcp'}
                      onClick={() => setPeek(currentPeek => currentPeek === 'mcp' ? 'none' : 'mcp')}
                    >
                      <Plug aria-hidden="true" />
                      <span>{t('home.peek.mcp')}</span>
                    </button>
                  )}
                </>}
              </div>

              <div className="home-composer-send">
                {(extensions.homeChips ?? []).map((Chip, index) => <Chip key={index} />)}
                <Button
                  type="submit"
                  variant="ai"
                  className="bm-hover"
                  aria-busy={sending || undefined}
                  disabled={sending || running || (!attempt.current && !text.trim())}
                >
                  <BrandMark size={16} mono state={sending || running ? 'thinking' : 'static'} aria-hidden="true" />
                  {sending || running ? t('homeChat.asking') : t('homeChat.ask')}
                </Button>
              </div>
            </div>
          </form>
        </Card>
      </div>

      {/* Deterministic 50ms Inline Vibe Quick-Peek Cards (never hijack typed Brain prompts!) */}
      {peek === 'stats' && agents.isSuccess && (
        <section className="home-peek-card" aria-label={t('home.peek.stats')}>
          <div className="home-peek-head">
            <h2>{t('home.peek.stats')}</h2>
            <div className="home-peek-head-actions">
              <Link className="ui-button ui-button--quiet" to="/usage">
                <span>{t('home.peek.openUsage')}</span>
                <ArrowUpRight aria-hidden="true" />
              </Link>
              <Button variant="quiet" onClick={() => setPeek('none')}>{t('home.peek.close')}</Button>
            </div>
          </div>
          <div className="home-peek-kpis">
            <div className="home-peek-kpi">
              <span className="home-peek-kpi-label">{t('usage.kpi.conversations')}</span>
              <span className="home-peek-kpi-val nums">{num(totalChats)}</span>
            </div>
            <div className="home-peek-kpi">
              <span className="home-peek-kpi-label">{t('usage.kpi.solved')}</span>
              <span className="home-peek-kpi-val nums">{solvedRate !== null ? `${num(solvedRate)}%` : '—'}</span>
            </div>
            <div className="home-peek-kpi">
              <span className="home-peek-kpi-label">{billingOn && billingStatus.data && typeof billingStatus.data.available === 'number' ? t('usage.kpi.credits') : t('usage.kpi.spend')}</span>
              <span className="home-peek-kpi-val nums">
                {billingOn && billingStatus.data && typeof billingStatus.data.available === 'number'
                  ? whole(language, billingStatus.data.available)
                  : <bdi dir="ltr">{money(totalMicro, spendCurrency, language)}</bdi>}
              </span>
            </div>
            <div className="home-peek-kpi">
              <span className="home-peek-kpi-label">{t('usage.kpi.liveFleet')}</span>
              <span className="home-peek-kpi-val nums">{num(liveList.length)}</span>
            </div>
          </div>
        </section>
      )}

      {peek === 'mcp' && chosenMcpAgent && (
        <section className="home-peek-card" aria-label={t('home.peek.mcp')}>
          <div className="home-peek-head">
            <div className="home-peek-head-actions">
              <h2>{t('home.peek.mcp')}</h2>
              {connectCandidates.length > 1 && (
                <select
                  aria-label={t('connect.page.pick')}
                  className="home-peek-select"
                  value={chosenMcpAgent.workspace_id}
                  onChange={event => setMcpWorkspaceId(event.target.value)}
                >
                  {connectCandidates.map(candidate => (
                    <option key={candidate.workspace_id} value={candidate.workspace_id}>
                      {shownAgentName(candidate.name, t)}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="home-peek-head-actions">
              <Link className="ui-button ui-button--quiet" to={`/workspaces/${encodeURIComponent(chosenMcpAgent.workspace_id)}/agent/use`}>
                <span>{t('home.peek.openConnect')}</span>
                <ArrowUpRight aria-hidden="true" />
              </Link>
              <Button variant="quiet" onClick={() => setPeek('none')}>{t('home.peek.close')}</Button>
            </div>
          </div>
          <ConnectPanel key={chosenMcpAgent.workspace_id} workspaceId={chosenMcpAgent.workspace_id} headingLevel={3} showTitle={false} />
        </section>
      )}

      {/* First-Time User (0 Agents, no conversations yet): 3 Verified Starter Blueprints */}
      {!conversing && agents.isSuccess && agentList.length === 0 && trail.length === 0 && (
        <section className="home-starters" aria-label={t('home.starters.title')}>
          <p className="home-starters-title">{t('home.starters.title')}</p>
          <div className="home-starters-grid">
            {([
              ['faq', 'home.starters.faqDesc'],
              ['site', 'home.starters.siteDesc'],
              ['woo', 'home.starters.wooDesc'],
            ] as const).map(([key, descKey]) => (
              <button
                key={key}
                type="button"
                className="home-starter-card"
                onClick={() => fill(t(`home.template.${key}Text` as MessageKey))}
              >
                <strong>{t(`home.template.${key}` as MessageKey)}</strong>
                <span>{t(descKey)}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Returning User: Recent Brain Conversations & Created Agents Trail */}
      {!conversing && trail.length > 0 && (
        <section className="home-history" aria-label={t('home.history.title')}>
          <div className="home-history-head">
            <h2>{t('home.history.title')}</h2>
            {agentList.length > 0 && (
              <Link className="ui-button ui-button--quiet" to="/agents">
                {t('home.history.browseAll', { n: agentList.length })}
              </Link>
            )}
          </div>
          <div className="home-history-list">
            {trail.map(entry => {
              const startedId = entry.actionCard ? build.started(entry.actionCard.key) : null;
              const startedName = startedId ? (agentNameById.get(startedId) ?? entry.actionCard!.card.label) : null;
              const isExpanded = expandedTrailId === entry.id;
              return <div key={entry.id} className="home-history-row">
                <div className="home-history-top">
                  <div className="home-history-main">
                    <Badge tone={entry.actionCard ? 'brand' : 'ai'}>
                      {t(!entry.actionCard ? 'home.history.accountQa' : startedId ? 'home.history.becameAgent' : 'home.history.offered')}
                    </Badge>
                    <p className="home-history-prompt bidi-auto" dir="auto">{entry.prompt}</p>
                  </div>
                  {entry.actionCard ? (
                    startedId ? (
                      <Link className="ui-button" to={talkPath(startedId)}>
                        <span dir="auto">{t('home.history.openAgent', { name: startedName ?? '' })}</span>
                        <ArrowUpRight aria-hidden="true" />
                      </Link>
                    ) : (
                      <Button
                        disabled={build.busyKey !== '' || build.recovering}
                        onClick={() => build.start(entry.actionCard!.key, entry.actionCard!.card.brief, entry.prompt)}
                      >
                        <span dir="auto">{entry.actionCard.card.label}</span>
                      </Button>
                    )
                  ) : entry.answer ? (
                    <Button
                      variant="quiet"
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedTrailId(isExpanded ? null : entry.id)}
                    >
                      {t(isExpanded ? 'home.history.hideAnswer' : 'home.history.viewAnswer')}
                    </Button>
                  ) : null}
                </div>
                {isExpanded && entry.answer && (
                  <div className="home-history-answer">
                    <StreamingMarkdown text={entry.answer} />
                  </div>
                )}
              </div>;
            })}
          </div>
        </section>
      )}

      {!conversing && <HomeDigest />}
    </div>

    <HomeAgentList agents={agents} build={build} signedOut={signedOut} signInShown={signInShown} />
  </section>;
}

const PAGE_AGENTS = 20;

function HomeAgentList({ agents, build, signedOut, signInShown }: {
  agents: UseQueryResult<AgentHome>; build: StartBuild; signedOut: boolean; signInShown: boolean;
}) {
  const t = useText();
  const num = useNumber();
  const revision = useApiAuthRevision();
  const [showAll, setShowAll] = useState(false);
  const [limit, setLimit] = useState(PAGE_AGENTS);
  const [query, setQuery] = useState('');
  const ready = agents.isSuccess && !agents.isFetching;
  const list = agents.data?.agents ?? [];
  const recovering = build.recovering;
  const needle = query.trim().toLocaleLowerCase();
  const filtered = needle && !recovering ? list.filter(agent => agent.name.toLocaleLowerCase().includes(needle)) : list;
  const expanded = showAll || Boolean(needle);
  const visible = recovering ? list : expanded ? filtered.slice(0, limit) : filtered.slice(0, SHOWN_AGENTS);
  const hasMore = !recovering && expanded && filtered.length > visible.length;
  const digest = useQuery({ queryKey: ['home-digest', revision], retry: false, staleTime: 30_000, enabled: agents.isSuccess && list.length > 0,
    queryFn: ({ signal }) => homeClient.digest('this_week', signal) });
  const weekly = new Map((digest.data?.agents ?? []).filter(agent => agent.state === 'measured' && agent.numbers)
    .map(agent => [agent.workspace_id, agent.numbers!.conversations]));
  const asked = visible.slice(0, SHOWN_AGENTS).filter(agent => agent.status !== 'unavailable');
  const next = useQueries({ queries: asked.map(agent => ({ queryKey: ['agent-next', revision, agent.workspace_id], retry: false, staleTime: 30_000,
    queryFn: ({ signal }: { signal: AbortSignal }) => readNext(agent.workspace_id, signal) })) });
  const openOf = new Map(asked.map((agent, index) => [agent.workspace_id, next[index]?.data?.open_cards?.[0] ?? null]));
  const stateOfAgent = new Map(asked.map((agent, index) => [agent.workspace_id, homeState(next[index]?.data)]));

  return <aside className="home-agents" aria-label="Your agents">
    <div className="home-agents-head">
      <h2>{t('home.list')}</h2>
      {agents.isSuccess && (
        <span className="home-agents-count nums" aria-label={t('home.count', { n: list.length })}>{num(list.length)}</span>
      )}
      {list.length > SHOWN_AGENTS && !recovering && (
        <Button variant="quiet" aria-expanded={showAll} onClick={() => { setShowAll(!showAll); setLimit(PAGE_AGENTS); }}>
          {showAll ? t('home.showFewer') : t('home.seeAll', { n: list.length })}
        </Button>
      )}
      {list.length > SHOWN_AGENTS && !recovering && (
        <Link className="ui-button ui-button--quiet" to="/agents">{t('home.openDirectory')}</Link>
      )}
    </div>
    {agents.isSuccess && showAll && list.length > SHOWN_AGENTS && !recovering && (
      <input
        type="search"
        className="home-agent-filter"
        dir="auto"
        aria-label={t('home.filter')}
        placeholder={t('home.filter')}
        value={query}
        onChange={event => { setQuery(event.target.value); setLimit(PAGE_AGENTS); }}
      />
    )}
    {agents.isLoading && <Loader label="Getting your agents" />}
    {(agents.isError || signedOut) && (signedOut
      ? (signInShown ? <EmptyState icon={Bot} title={t('home.signedOut')} /> : <SignInNeeded title={t('home.unavailable')} signedOut={t('home.signedOut')} />)
      : <ErrorState title={t('home.unavailable')} description={t('home.unavailable.text')}>
        <Button onClick={() => { void agents.refetch(); }}>{t('home.reload')}</Button></ErrorState>)}
    {agents.isSuccess && agents.data?.copy_enabled && <CopyOffers />}
    {agents.isSuccess && list.length === 0 && <EmptyState icon={Bot} title={t('home.empty')} description={t('homeChat.empty.text')} />}
    {agents.isSuccess && <div className="home-agent-grid">{visible.map(agent => <AgentHomeCard key={agent.workspace_id}
      agent={agent} copyEnabled={Boolean(agents.data.copy_enabled)} onRefresh={async () => { await agents.refetch(); }}
      weekly={weekly.get(agent.workspace_id) ?? null} needs={openOf.get(agent.workspace_id) ?? null} state={stateOfAgent.get(agent.workspace_id) ?? null}>
      {recovering && <Button disabled={!ready || build.busyKey !== ''} onClick={() => build.recover(agent.workspace_id)}>{t('home.sendTo')} <bdi dir="auto">{agent.name}</bdi></Button>}
    </AgentHomeCard>)}
    </div>}
    {hasMore && <Button variant="quiet" className="home-agents-more" onClick={() => setLimit(n => n + PAGE_AGENTS)}>{t('home.showMore')}</Button>}
  </aside>;
}

function Message({ who, text }: { who: 'you' | 'designer'; text: string }) {
  const t = useText();
  return <Card className={`brain-msg brain-msg--${who === 'you' ? 'you' : 'brain'}`} aria-label={who === 'you' ? 'Your message' : 'Brain message'}>
    <p className="brain-who">{who === 'you' ? t('studio.you') : t('studio.brain')}</p><StreamingMarkdown text={text} />
  </Card>;
}

function HomeQuestion({ answer, open }: { answer: QuestionAnswer; open: boolean }) {
  const t = useText();
  return <Card className="brain-msg brain-msg--brain" aria-label="Brain message">
    <p className="brain-who">{t('studio.brain')}</p>
    {answer.questions.map((question, index) => <div key={`q${index}`} className="brain-question">
      <StreamingMarkdown text={question.question} />
      {question.choices && question.choices.length > 0 && <ul className="brain-choices">
        {question.choices.map((choice, choiceIndex) => <li key={`q${index}-c${choiceIndex}`} dir="auto">
          {choiceLabel(choice, choiceIndex, question.choices!.length, t('questions.recommended'))}</li>)}
      </ul>}
    </div>)}
    {open && <p className="brain-hint">{t('homeChat.answerBelow')}</p>}
  </Card>;
}

const recommendsWork = (output: unknown) => output !== null && typeof output === 'object' && !Array.isArray(output)
  && typeof (output as Record<string, unknown>).required_capability === 'string';

function HomeTurn({ runId, onSettled, onStatus, onTryAgain, canonicalTexts, questionSaved }: {
  runId: string; onSettled: (result: WorkspaceRunResult) => void; onStatus: (status: string) => void; onTryAgain: () => void; canonicalTexts: string[];
  questionSaved: boolean;
}) {
  const t = useText();
  const view = useKernelRun('', runId, homeConversationClient.result);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const stoppingRef = useRef(false);
  const settledRef = useRef('');
  const settle = useRef(onSettled); settle.current = onSettled;
  const status = useRef(onStatus); status.current = onStatus;
  useEffect(() => { status.current(view.result?.status ?? ''); }, [view.result?.status]);
  useEffect(() => {
    if (view.result && isTerminal(view.result.status) && settledRef.current !== runId) { settledRef.current = runId; settle.current(view.result); }
  }, [view.result, runId]);
  async function stop() {
    if (stoppingRef.current) return;
    stoppingRef.current = true; setStopping(true); setStopError('');
    try { await kernelRunClient.cancel(runId); view.refresh(); }
    catch { setStopping(false); setStopError(t('studio.stopUnconfirmed')); }
    finally { stoppingRef.current = false; }
  }
  if (view.loading) return <Loader label={t('studio.loadingTurn')} />;
  if (!view.result) return <ErrorState title={t('studio.turnUnavailable')} description={t('studio.turnUnavailableText')}>
    <Button onClick={view.retry}>{t('studio.retryTurn')}</Button></ErrorState>;
  const data = view.result;
  const outcome = runOutcome(data.status, { output: data.output, partial: data.partial, reason: data.limit_reason,
    unresolvedOperations: data.unresolved_operations, source: 'result_get' });
  const live = unsavedText(view.text, canonicalTexts);
  const unsavedFinal = typeof outcome.content === 'string' ? unsavedText(outcome.content, canonicalTexts) : '';
  const idle = data.status === 'interrupted';
  if (data.status === 'completed' && !view.error) {
    const asked = data.output !== null && typeof data.output === 'object' ? questionAnswer((data.output as Record<string, unknown>).questions) : null;
    if (asked) return questionSaved ? null : <HomeQuestion answer={asked} open />;
    if (recommendsWork(data.output)) return <Card className="brain-msg brain-msg--brain" aria-label="Brain message">
      <p className="brain-who">{t('studio.brain')}</p>
      <p className="brain-work">{t('homeChat.needsBuild')}</p>
    </Card>;
  }
  if (outcome.terminal && data.status === 'completed' && !unsavedFinal && !view.error) return null;
  return <Card className="brain-msg brain-msg--brain" aria-label="Brain response">
    <p className="brain-who">{t('studio.brain')}</p>
    {!idle && (!outcome.terminal || view.tools.length > 0) && <RunActivity brain tools={view.tools} status={data.status}
      connected={view.connection === 'open'} checking={view.checking} waiting={false} headStartMs={view.headStartMs} />}
    {(outcome.terminal || !['admitted', 'running', 'waiting_approval'].includes(data.status))
      && <p role="status" className="brain-status"><span>{statusWords(t, data.status, data.limit_reason, outcome.text)}</span> {outcome.saved && <SavedBadge status={data.status} />}</p>}
    <RunOutcomeNotice runId={runId} status={data.status} failure={view.failure} reason={view.failureReason} limit={data.limit_reason} onTryAgain={onTryAgain} onResumed={view.retry} />
    {view.error && <ErrorState title={t('studio.savedUnavailable')}>
      <Button onClick={view.refresh}>{t('studio.retryTurn')}</Button></ErrorState>}
    {view.connection === 'lost' && !outcome.terminal && !idle && <ErrorState title={t('studio.connectionLost')}>
      <Button onClick={view.retry}>{t('studio.retryConnection')}</Button></ErrorState>}
    {live && !outcome.terminal && <StreamingMarkdown text={live} />}
    {/* a run still going saves what it said so far as its partial, the live text's own words: shown only without them (Studio's rule) */}
    {unsavedFinal && (outcome.terminal || !live) && <StreamingMarkdown text={unsavedFinal} />}
    {!outcome.terminal && !idle && <Button variant="danger" disabled={stopping || view.stopping} onClick={() => void stop()}>{stopping || view.stopping ? t('run.stopping') : t('run.stop')}</Button>}
    {stopError && <ErrorState title={stopError} />}
  </Card>;
}

export function NewAgentRedirect() {
  const [search] = useSearchParams();
  const kept = new URLSearchParams();
  for (const name of ['brief', 'template']) { const value = search.get(name); if (value) kept.set(name, value); }
  const query = kept.toString();
  return <Navigate to={query ? `/?${query}` : '/'} replace />;
}
