import { gradedCounts } from '../components/gradedCounts';
import { ArrowUp, PanelRightOpen, Paperclip } from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiFixError, getApiAuthRevision, retryTransportOnce, SessionBusyError } from '../api/client';
import { designerClient, type DesignerMessage } from '../api/designerClient';
import { recallSending, recallSent, rememberSent } from '../api/sentMemory';
import { isBrief, recallBrief, type StartBrief } from '../brain/startBrief';
import type { RunResult, StartBody } from '../api/generated';
import { kernelRunClient } from '../api/kernelRunClient';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useLanguage, useText, type MessageKey } from '../i18n';
import { useKernelRun } from '../hooks/useKernelRun';
import { publishRunTools } from '../hooks/runTools';
import { useRunCursor } from '../hooks/useRunCursor';
import { useDockHeight } from '../hooks/useDockHeight';
import { runOutcome } from '../runOutcome';
import { statusWords } from '../components/runWords';
import { RunOutcomeNotice } from '../components/RunOutcomeNotice';
import { isAuthFailure } from '../components/SignInNeeded';
import { RunActivity, toolLabelIn } from '../components/RunActivity';
import { useTurnStore } from '../store/turnFacts';
import { foldableSteps } from '../components/runFold';
import { SelfTestProgress } from '../components/SelfTestProgress';
import { SelfTestNotice } from '../components/SelfTestNotice';
import { BackgroundTasks } from '../components/BackgroundTasks';
import { StreamingMarkdown } from '../components/ui/StreamingMarkdown';
import { Button, Card, ErrorState, Loader } from '../components/ui/primitives';
import { SessionModeControl } from '../components/SessionModeControl';
import { NativeApprovals } from '../components/NativeApprovals';
import type { ApprovalDecisionCommitted } from '../components/KernelApprovalCard';
import { QuestionRun } from '../components/QuestionRun';
import { AnsweredQuestions } from '../components/AnsweredQuestions';
import { BuildCardRecord } from '../components/BuildCardRecord';
import { DesignerChecklist } from '../components/DesignerChecklist';
import { RecordLineNote } from '../components/RecordLineNote';
import { AttachButton, AttachmentComposer, PASTED_NAME, useAttachmentComposer } from '../components/AttachmentComposer';
import { AgentAvatar } from '@agentogami/brand';
import { useViewMode } from '../store/viewMode';
import { useAgentTitle } from '../hooks/useAgentTitle';
import { CredentialCard } from '../components/CredentialCard';
import { PastedKeyCard } from '../components/PastedKeyCard';
import { pastedKeysIn, showPastedKeys } from '../api/credentialClient';
import { isolate } from '../components/hostPhrases';
import { keptWorkInput, requiredWork, SwitchToWork, type WorkControls } from '../components/SwitchToWork';
import { Blueprint, BlueprintChanges, useBlueprint, useBlueprintChanges } from '../components/Blueprint';
import { SpecReviewCard } from '../components/SpecReviewCard';
import { GoLiveCard } from '../components/cards/GoLiveCard';
import { WeeklyCard } from '../components/cards/WeeklyCard';
import { TryCard } from '../components/cards/TryCard';
import { TestReportCard } from '../components/cards/TestReportCard';
import { DraftCard, KeySkip, NeedsDock, SourcesCard } from '../components/cards/SmallCards';
import { OrigamiSheet, type SheetTab } from '../components/OrigamiSheet';
import { jumpToCardEvent } from '../components/cardJump';
import { openCards, type Target } from '../components/nextStep';
import { takeStagedHomeFiles } from '../store/stagedHomeFiles';
import { useStripFacts } from '../components/StatusStrip';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { KnowledgeCard } from '../components/KnowledgeCard';
import { replaceable } from '../components/knowledgeReplace';
import { PageChoiceCard, PAGE_CHOICE_CARD_ID } from '../components/PageChoiceCard';
import { readKnowledge, readPageChoice, selectDocument } from '../api/knowledgeCardsClient';
import { readReview } from '../api/designerFlowClient';
import { documentSourceId, loadHeld, saveHeld, unreadKey, unreadOf, type HeldDocuments } from '../api/unreadDocs';
import { authIdentity, useAuth } from '../hooks/useAuth';
import { SavedBadge } from '../components/SavedBadge';
import { useHostText, useNumber } from '../components/hostPhrases';
import { unsavedText } from '../components/liveText';
import { useTabStatus } from '@agentogami/brand';
import { answeredByPaymentDialog } from '../components/paymentRefusal';
import './Studio.css';

/** `knowledge`: the attached documents the client ticked "Add to my agent's knowledge" for; their selections are posted once the run that carries
 * them is admitted (the same order as the Documents card in Advanced › Files: the run starts, then each selection names that run). */
/** The files the tick may add by itself: pdf, docx, txt and md. A CSV can carry columns to keep internal (P69) and the Documents card in Advanced › Files asks about
 * them; JSON is refused by the document reader; a file named like a source the agent already has (P70) needs the replace choice. */
const KNOWLEDGE_TYPES = /\.(pdf|docx|txt|md)$/i;
type LeftOut = { name: string; why: 'csv' | 'json' | 'same' };
function splitForKnowledge(files: readonly { name: string; ref: string }[], sources: readonly { kind: string; source: string; index?: string }[], index: string) {
  const add: { name: string; ref: string }[] = [], left: LeftOut[] = [];
  for (const file of files) {
    if (/\.csv$/i.test(file.name)) left.push({ name: file.name, why: 'csv' });
    else if (/\.json$/i.test(file.name)) left.push({ name: file.name, why: 'json' });
    else if (!KNOWLEDGE_TYPES.test(file.name)) left.push({ name: file.name, why: 'json' });
    else if (replaceable(sources, index, file.name).length > 0) left.push({ name: file.name, why: 'same' });
    else add.push(file);
  }
  return { add, left };
}

type DesignerRequest = { sessionId: string; body: StartBody; attachmentIds?: readonly string[]; origin?: 'explicit-work';
  /** What the person typed, when Studio added its own words to the input (the knowledge cue): the box is cleared of exactly this. */
  typed?: string;
  knowledge?: { index: string; documents: readonly { name: string; ref: string }[] } };

const dockOwners = ['.designer-studio', '.agent-brain-pane', '.agent-page-content'] as const;

function parseSheetTab(raw: string | null): SheetTab | null {
  // `connect`, the sheet's old Use your agent tab: its Go live card is on Tests (the agent page sends it to its Use your agent tab)
  return raw === 'connect' ? 'tests' : raw === 'try' || raw === 'tests' || raw === 'knowledge' ? raw : null;
}

/** 05.16 / ,canonical designer conversation, native turns only. */
export function Studio({ agentPage = false, proposalVisible = true, tryCard = true }: { agentPage?: boolean; proposalVisible?: boolean; tryCard?: boolean }) {
  const { id = '' } = useParams();
  const authRevision = useApiAuthRevision();
  return <DesignerStudio key={JSON.stringify([authRevision, id])} workspaceId={id} authRevision={authRevision} agentPage={agentPage} proposalVisible={proposalVisible} tryCard={tryCard} />;
}

/** The first message of an agent a "Start building" card made. The host keeps the brain's brief as the person's message, so the person's own
 * words are shown as theirs, with the brief folded under a neutral label; with no words kept, the brief alone, labelled as the brain's. */
function BriefMessage({ kept }: { kept: StartBrief }) {
  const t = useText();
  const typed = kept.typed.trim();
  return <Card className="studio-msg studio-msg--you" aria-label={typed ? 'Your message' : 'Brief from the brain'}>
    <p className="studio-who">{typed ? t('studio.you') : t('studio.briefLabel')}</p>
    {typed && <StreamingMarkdown text={typed} />}
    {typed !== kept.brief.trim() && <details className="studio-brief">
      <summary>{typed ? t('studio.briefLabel') : t('studio.briefShow')}</summary>
      <StreamingMarkdown text={kept.brief} />
    </details>}
  </Card>;
}

function DesignerStudio({ workspaceId, authRevision, agentPage, proposalVisible, tryCard }: {
  workspaceId: string; authRevision: number; agentPage: boolean; proposalVisible: boolean; tryCard: boolean;
}) {
  const t = useText();
  const { advanced } = useViewMode();
  const agentTitle = useAgentTitle(workspaceId);
  const [search] = useSearchParams();
  const location = useLocation();
  const setRunCursor = useRunCursor();
  const designDestination = !agentPage || location.pathname.endsWith('/design');
  const history = useQuery({ queryKey: ['designer-history', authRevision, workspaceId], retry: retryTransportOnce,
    queryFn: ({ signal }) => designerClient.history(workspaceId, signal) });
  const historyReady = Boolean(history.data) && history.isSuccess && !history.isFetching;
  // N6: a workspace with no saved proposal answers 404 (a console error each time it is asked), so the answer, "none" too, is kept
  // until the workspace says the proposal file was written (useBlueprint's events) or the person presses Retry.
  const proposal = useQuery({ queryKey: ['designer-proposal', authRevision, workspaceId], retry: false, staleTime: Infinity,
    queryFn: ({ signal }) => designerClient.proposal(workspaceId, signal) });
  // 05.59: the card under the brain's message when it has mapped the client's site (the plan its own propose_pages call produced).
  // Asked again whenever a turn settles; a workspace with nothing mapped answers none. A read that fails is said in the conversation
  // with a Retry (owner bug 2026-11-01: the card was simply missing while the brain kept pointing at it).
  // A read that fails for a passing reason (a server error, a cut connection) is asked twice more, quietly, before the conversation says
  // so: most agents have no site map at all, and a busy host's one failed read put a red box on their page (S1-R2-03). A refusal (4xx)
  // is not asked again.
  const pageChoice = useQuery({ queryKey: ['designer-page-choice', authRevision, workspaceId], staleTime: Infinity,
    retry: (count, error) => count < 2 && !(error instanceof ApiFixError && error.status < 500),
    queryFn: ({ signal }) => readPageChoice(workspaceId, signal) });
  const runId = search.get('brain_run') || (designDestination ? search.get('run') : null) || history.data?.latestRunId || '';
  const sessionId = history.data?.sessionId || `brain:${workspaceId}`;
  // Observe the exact cache/authority used by SessionModeControl. Omission
  // may use a selected mode only after this canonical session can be read.
  const mode = useQuery({ queryKey: ['session-mode', authRevision, workspaceId, sessionId],
    enabled: Boolean(history.data), retry: retryTransportOnce, queryFn: () => api.sessionMode(workspaceId, sessionId) });
  const host = useHostText();
  const modeReady = mode.data?.session_id === sessionId && !mode.isError && !mode.isFetching;
  const attachments = useAttachmentComposer(sessionId, authRevision, historyReady && modeReady);
  // "Add to my agent's knowledge" (design chat only): shown when the conversation has a knowledge index. The visible tick is the approval.
  const knowledge = useQuery({ queryKey: ['designer-knowledge', authRevision, workspaceId], retry: false,
    queryFn: ({ signal }) => readKnowledge(workspaceId, signal) });
  const knowledgeIndex = knowledge.data?.available ? knowledge.data.index : null;
  const [addToKnowledge, setAddToKnowledge] = useState(true);
  const number = useNumber();
  // The documents whose selections this page stored for a run (set when that run's selections are posted; kept for a reload, see unreadDocs.ts). When that run
  // has ended, the ones the knowledge index does not hold as sources are saved but unread: `unread` then shows ONE button that hands them to the designer again,
  // for a new run (owner bug 2026-11-04). The index decides, never the run's live steps: a refused or failed read, a read of 3 of 8, or a missed frame would lie.
  useAuth();   // the Google email may become known after the first paint: the key below follows who the page is for
  const heldKey = unreadKey(workspaceId, authIdentity());
  const storedHeld = useMemo(() => loadHeld(heldKey), [heldKey]);
  const [heldNow, setHeldNow] = useState<{ key: string; value: HeldDocuments | null } | null>(null);
  const held = heldNow && heldNow.key === heldKey ? heldNow.value : storedHeld;
  const keepHeld = (next: HeldDocuments | null) => { setHeldNow({ key: heldKey, value: next }); saveHeld(heldKey, next); };
  // The run whose end this page has read the index after: the offer waits for that read, so it is never made from an index read before the designer finished.
  const [indexChecked, setIndexChecked] = useState('');
  const [reading, setReading] = useState(false);
  const readingRef = useRef(false);
  const [knowledgeNote, setKnowledgeNote] = useState('');
  const [text, setText] = useState('');
  // Quick win 3: pages ticked on the open page-choice card (null: no card waiting for its button).
  const [offeredPages, setOfferedPages] = useState<number | null>(null);
  const [submitted, setSubmitted] = useState({ runId: '', text: '' });
  // The message of the run on screen: what was just sent, or what this tab remembers for a run still working after a reload (D9).
  // The optimistic text belongs to the run that took it: for any other run on screen (a question card's answer, a build approval that
  // continues in another run, Back to an earlier run) only that run's own remembered message can show, never a stale one out of order.
  const sentText = runId ? (submitted.runId === runId && submitted.text) || recallSent(runId) : '';
  const startBrief = recallBrief(workspaceId);   // set when a "Start building" card made this agent: its first message is the brain's brief
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [terminalRun, setTerminalRun] = useState('');
  // The saved status of the turn on screen, so the page can stop saying "working" for a run that is interrupted (M5).
  const [turnStatus, setTurnStatus] = useState('');
  useEffect(() => { setTurnStatus(''); }, [runId]);
  const blueprint = useBlueprint(workspaceId, terminalRun);
  const blueprintChanges = useBlueprintChanges(blueprint.data);
  // The host's record lines (a finished self-test, the person's Go live) come with the conversation, so it is read again when the
  // test or live step moves or the person's Go live click is answered: a message written before ("the self-test is queued", "it is not
  // live") is then followed by what the platform recorded, without a reload (walk of 2026-12-14).
  const deliveredAt = useTurnStore(state => state.byWorkspace[workspaceId]?.deliveredAt ?? null);
  const recordMoment = blueprint.data ? `${blueprint.data.steps.filter(step => step.key === 'test' || step.key === 'live')
    .map(step => `${step.key}:${step.state}`).join(',')}|${deliveredAt ?? ''}` : null;
  const seenMoment = useRef(recordMoment);
  useEffect(() => {
    if (recordMoment === null || seenMoment.current === recordMoment) return;
    const first = seenMoment.current === null;
    seenMoment.current = recordMoment;
    if (!first) void history.refetch();   // the first read of the steps is no change: the conversation was read with the page
  }, [recordMoment, history]);
  const [mobilePane, setMobilePane] = useState<'chat' | 'agent'>('chat');
  const [switching, setSwitching] = useState(false);
  const [workStarting, setWorkStarting] = useState(false);
  const workStartingRef = useRef(false);
  const switchingRef = useRef(switching); switchingRef.current = switching;
  const workBusy = (value: boolean) => { workStartingRef.current = value; setWorkStarting(value); };
  const [queued, setQueued] = useState<DesignerRequest[]>([]);
  // Build decisions the run on screen acknowledged in this page (P59 with D12): see echoedRecords. Whenever the run on screen
  // changes (a new turn, or Back to an earlier one) its live turn mounts afresh with nothing acknowledged, so this starts again,
  // with the run's records already in the history as `before`: none of them can be a decision this page goes on to make.
  const [acknowledged, setAcknowledged] = useState<Acknowledged>({ run: '', before: null, events: [] });
  useEffect(() => {
    if (!history.data) return;
    const messages = history.data.messages;
    setAcknowledged(old => old.run === runId && old.before !== null ? old
      : { run: runId, before: new Set(messages.filter(message => message.buildRecord && message.id.startsWith(`${runId}:`)).map(message => message.id)), events: [] });
  }, [runId, history.data]);
  const echoed = echoedRecords(history.data?.messages ?? [], runId, acknowledged);
  // Slice 2: the status strip says a message waits behind a working turn (L4) and that a message did not reach the designer (R1).
  const publishTurn = useTurnStore(state => state.publish);
  useEffect(() => { publishTurn(workspaceId, { queued: queued.length, sendFailed: Boolean(error) }); }, [workspaceId, queued.length, error, publishTurn]);
  const draft = useRef(text);
  draft.current = text;
  const inFlight = useRef(false);
  const admittedRun = useRef('');
  const attempt = useRef<DesignerRequest | null>(null);
  const alive = useRef(true);
  const binding = useRef({ sessionId, runId }); binding.current = { sessionId, runId };
  const endRef = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  useDockHeight(dock, dockOwners);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (document.querySelector('.designer-conversation [aria-label="Approval request"]')) return;
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [history.data, runId]);
  // Slice 3: the cards at the end of the conversation arrive with the review, after the history: when what they show changes, the
  // conversation follows them to its end, so the newest card (and its button) is in view.
  const reviewFacts = useQuery({ queryKey: ['designer-review', authRevision, workspaceId], retry: false, queryFn: ({ signal }) => readReview(workspaceId, signal) }).data;
  const workspaceFacts = useQuery({ queryKey: ['native-run-workspace', authRevision, workspaceId, reviewFacts?.spec?.spec_hash ?? null], retry: false,
    queryFn: ({ signal }) => kernelRunClient.workspace(workspaceId, signal) });
  const built = typeof workspaceFacts.data?.client_agent_id === 'string' && workspaceFacts.data.client_agent_id.trim() !== '';
  const stripFacts = useStripFacts(workspaceId);
  // the chip counts the graded tests (cases a limit stopped before a verdict are not graded): "2/3", never "2/11"
  const stripTest = stripFacts.built?.test;
  const testCounts = stripTest ? { passed: stripTest.passed, of: stripTest.passed !== null && stripTest.of !== null
    ? gradedCounts(stripTest.passed, stripTest.of, stripTest.failed).graded : stripTest.of } : null;
  const openTargets = openCards(stripFacts);
  const resumingTry = Boolean(search.get('try_run')) || recallSending(workspaceId) !== null;
  const requestedSheet = parseSheetTab(search.get('sheet'));
  const breakpoint = useBreakpoint();
  const [sheetOverride, setSheetOverride] = useState<'open' | 'folded' | null>(() => requestedSheet ? 'open' : null);
  const [sheetTab, setSheetTab] = useState<SheetTab>(() => requestedSheet ?? (resumingTry ? 'try' : 'tests'));
  const userPickedTab = useRef(Boolean(requestedSheet));
  const [focusTryTick, setFocusTryTick] = useState(0);
  useEffect(() => {
    if (requestedSheet) {
      userPickedTab.current = true;
      setSheetOverride('open');
      setSheetTab(requestedSheet);
    }
  }, [requestedSheet]);
  useEffect(() => { if (resumingTry) { setSheetOverride('open'); setSheetTab('try'); } }, [resumingTry]);
  const cardsShown = reviewFacts ? [reviewFacts.spec?.spec_hash, reviewFacts.deliver.clicked, reviewFacts.deliver.available, reviewFacts.approval.approved,
    reviewFacts.gates?.evaluation_id, reviewFacts.draft !== null].join('|') : '';
  useEffect(() => {
    if (!cardsShown || document.querySelector('.designer-conversation [aria-label="Approval request"]')) return;
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [cardsShown]);
  // The conversation sticks to its end while the person is there: a card that arrives later (the try card, the test report) or text that
  // streams in keeps the newest card in view; a person who scrolled up to read is left where they are.
  // Only the conversation's own scroll area moves (where it is the scroller, as on a wide screen); the page itself is never scrolled here.
  useEffect(() => {
    const box = endRef.current?.parentElement;
    if (!box) return;
    const near = () => box.scrollHeight - box.scrollTop - box.clientHeight < 48;
    let atEnd = true;
    const onScroll = () => { atEnd = near(); };
    box.addEventListener('scroll', onScroll, { passive: true });
    const grown = new MutationObserver(() => { if (atEnd && box.scrollHeight > box.clientHeight) box.scrollTop = box.scrollHeight; });
    grown.observe(box, { childList: true, subtree: true, characterData: true });
    return () => { box.removeEventListener('scroll', onScroll); grown.disconnect(); };
  }, []);
  const current = () => alive.current && authRevision === getApiAuthRevision();
  // Offered only for the turn on screen, once it has ended and the index has been read after that: the held documents that the index does not hold.
  const notRead = held && held.runId === runId && terminalRun === runId && indexChecked === runId && knowledge.data
    ? unreadOf(held, knowledge.data.sources) : [];
  const unread = held && notRead.length > 0 ? { index: held.index, documents: notRead } : null;
  async function transmit(request: DesignerRequest, explicitWork = false) {
    // Only the exact unresolved attempt may retry without a current history read.
    if (inFlight.current || switchingRef.current || (workStartingRef.current && !explicitWork)
      || !modeReady || (!historyReady && request !== attempt.current)) return;
    attempt.current = request;
    inFlight.current = true; setSending(true); setError('');
    const ownsRequest = () => current() && binding.current.sessionId === request.sessionId && binding.current.runId === runId;
    let definitelyRefused = false;
    try {
      const admitted = await designerClient.start(request.sessionId, request.body);
      if (!current()) return;
      if (typeof admitted.run_id !== 'string' || !admitted.run_id) throw new Error(t('studio.admissionIncomplete'));
      attempt.current = null;
      admittedRun.current = admitted.run_id;
      rememberSent(admitted.run_id, request.body.input);
      attachments.consume(request.attachmentIds ?? []);
      setSubmitted({ runId: admitted.run_id, text: request.body.input });
      if (request.origin !== 'explicit-work') setText(value => value === (request.typed ?? request.body.input) ? '' : value);
      setTerminalRun('');
      keepHeld(null);   // a new turn is on its way: the offer to read is used up (or no longer true); a hand-off below holds its own documents
      setQueued(entries => entries.filter(entry => entry.body.request_key !== request.body.request_key));
      setRunCursor(agentPage ? 'brain_run' : 'run', admitted.run_id);
      if (request.knowledge) await addDocuments(request.knowledge, admitted.run_id);
    } catch (reason) {
      if (!current()) return;
      if (reason instanceof SessionBusyError) {
        definitelyRefused = true;
        setQueued(entries => entries.some(entry => entry.body.request_key === request.body.request_key) ? entries : [...entries, request]);
        if (binding.current.sessionId === request.sessionId) {
          if (request.origin !== 'explicit-work') setText(value => value === (request.typed ?? request.body.input) ? '' : value);
          attachments.consume(request.attachmentIds ?? []);
        }
        if (!ownsRequest()) return;
        setTerminalRun('');
        try {
          const [canonical, active] = await Promise.all([
            designerClient.history(workspaceId), designerClient.result(workspaceId, reason.conflict.active_run_id),
          ]);
          if (!ownsRequest()) return;
          if (canonical.sessionId !== request.sessionId || canonical.latestRunId !== active.run_id || active.run_id !== reason.conflict.active_run_id)
            throw new Error(t('studio.changedConversation'));
          attempt.current = null;
          setRunCursor(agentPage ? 'brain_run' : 'run', active.run_id);
          void history.refetch();   // the saved conversation now has the run that holds the session (a platform-started one says so)
        } catch {
          if (ownsRequest()) setError(t('studio.verifyFailed'));
        }
      } else if (answeredByPaymentDialog(reason)) {
        // 402 (credits, plan, paused): refused for good, and the payment dialog already has the server's sentence. The draft stays.
        definitelyRefused = true;
        if (attempt.current === request) attempt.current = null;
      } else setError(isAuthFailure(reason) ? t('auth.midSession') : t('studio.retryCheck'));
    } finally {
      inFlight.current = false;
      // A definite refusal cannot keep an obsolete admission attempt in charge.
      // Preserve its queued request; only current canonical truth may drain it.
      if (definitelyRefused && current() && !ownsRequest() && attempt.current === request) {
        attempt.current = null; setQueued(entries => [...entries]);
      }
      if (current()) setSending(false);
    }
  }
  /** The ticked documents of a message that is now a run: one selection each, for that run (the host issues it; the designer reads exactly that
   * document). A selection that fails is named in a notice (the files stay attached to the message, and the Documents card in Advanced › Files can add them). */
  async function addDocuments(chosen: NonNullable<DesignerRequest['knowledge']>, forRun: string) {
    // All the selections in one round trip; a failed one is named while the others stand.
    const settled = await Promise.allSettled(chosen.documents.map(item => selectDocument(chosen.index, forRun, item.ref)));
    const failed = chosen.documents.filter((_, position) => settled[position].status === 'rejected').map(item => item.name);
    // Held only once the selections have settled, and only the ones the host stored: a document whose selection failed was never handed over.
    if (current()) keepHeld({ runId: forRun, index: chosen.index, documents: await Promise.all(chosen.documents.flatMap((item, position) =>
      settled[position].status === 'fulfilled' ? [documentSourceId(workspaceId, item.ref).then(sourceId => ({ name: item.name, ref: item.ref, sourceId }))] : [])) });
    if (failed.length > 0 && current()) setKnowledgeNote(t('studio.knowledgeNotAdded', { names: failed.join(', ') }));
    if (current()) void knowledge.refetch();
  }
  /** 05.38, 05.59: the page-choice card's (and the documents card's) hand-off. The client's tick list needs the very run that will read it, so this starts a
   * designer run with a short message and returns its id; a busy or unready designer refuses instead of queueing, since a
   * queued message would be a different run. */
  const handOffReady = () => !(inFlight.current || attempt.current || switchingRef.current || workStartingRef.current || !historyReady || !modeReady
    || (runId && terminalRun !== runId) || queued.length > 0);
  async function handOff(input: string, platformText: string = input): Promise<string> {
    if (!handOffReady()) throw new Error(t('studio.busy'));
    admittedRun.current = '';
    // Studio's own sentence (all of `input` unless the card says which start or end it is) is never the client's words
    await transmit({ sessionId, body: { input, ...(platformText ? { platform_text: platformText } : {}), request_key: crypto.randomUUID() } });
    if (!admittedRun.current) throw new Error(t('studio.notTaken'));
    return admittedRun.current;
  }
  /** The self-test notice's button: the hand-off goes as an ordinary message through the composer's own send path (`transmit`). */
  async function continueAfterSelfTest(): Promise<boolean> {
    // `handOffReady` is the same readiness `transmit` needs, and it includes a kept failed attempt and a send in flight (refs): false means nothing was sent.
    if (!handOffReady()) return false;
    admittedRun.current = '';
    const handoff = t('studio.selfTestHandoff');
    await transmit({ sessionId, attachmentIds: [], body: { input: handoff, platform_text: handoff, request_key: crypto.randomUUID() } });
    return Boolean(admittedRun.current);   // like `handOff`: true only once the host answered 202 with a run id
  }
  /** The "Read these documents now" button: the same hand-off sentence the tick adds, as a message of its own, with the same documents selected again for
   * the new run (a selection names the run that will read it, so the earlier ones cannot be reused). Guarded like the other hand-offs: nothing is sent while a
   * turn is working or another send is in flight, and a second tap while one is on its way sends nothing. Every tap is a new request key. */
  async function readNow() {
    const offer = unread;
    if (!offer || readingRef.current || !handOffReady()) return;
    readingRef.current = true; setReading(true);
    try {
      const n = offer.documents.length;
      const cue = n === 1 ? t('knowledge.handoff.document') : t('knowledge.handoff.documents', { n });
      await transmit({ sessionId, attachmentIds: [], knowledge: { index: offer.index, documents: offer.documents },
        body: { input: cue, platform_text: cue, request_key: crypto.randomUUID() } });
    } finally { readingRef.current = false; if (alive.current) setReading(false); }
  }
  /** M4: "send the same message again" after a failed turn. The message is the last thing the person said in this conversation
   * (the saved history, or what was just submitted); a new request key makes it a new turn, never a replay of the failed one. */
  function retryFailed() {
    if (inFlight.current || attempt.current || switchingRef.current || workStartingRef.current || !historyReady || !modeReady || queued.length > 0) return;
    const said = [...(history.data?.messages ?? [])].reverse().find(message => message.who === 'you' && message.id.startsWith(`${runId}:`))?.text ?? sentText;
    if (!said.trim()) return;
    void transmit({ sessionId, attachmentIds: [], body: { input: said, request_key: crypto.randomUUID() } });
  }
  // D20 (e2e lane A): Enter right after a reply settles (the saved conversation is being read again) used to be ignored. The
  // message stays in the box and is sent as soon as the conversation and the mode are ready; nothing is sent twice.
  const [wantSend, setWantSend] = useState(false);
  // Only a conversation or mode that cannot be read holds Send off; one that is merely being read again does not (D20).
  const sendBlocked = history.isError || mode.isError || (!attempt.current && !history.data) || mode.data?.session_id !== sessionId;
  function send() {
    if (inFlight.current || switchingRef.current || workStartingRef.current || attachments.uploading) return;
    if (!modeReady || (!historyReady && !attempt.current)) {
      if ((draft.current.trim() || attempt.current) && !history.isError && !mode.isError) setWantSend(true);
      return;
    }
    setWantSend(false);
    // An unresolved attempt owns every retry gesture, even after draft edits.
    if (attempt.current) { void transmit(attempt.current); return; }
    if (!historyReady || !draft.current.trim()) return;
    const { refs, ids, files } = attachments.snapshot();
    // Ticked: the message also carries the sentence the designer is taught to act on, and the documents' selections follow the run.
    const named = splitForKnowledge(files, knowledge.data?.sources ?? [], knowledge.data?.index ?? '').add;
    const adding = knowledgeIndex !== null && addToKnowledge && named.length > 0;
    const cue = named.length === 1 ? t('knowledge.handoff.document') : t('knowledge.handoff.documents', { n: named.length });
    setKnowledgeNote('');
    // "Interrupted: resume, or send new input": a message typed while the run is interrupted is the new input. It is sent now and
    // supersedes (ends) the interrupted run, which the host allows for an interrupted run only (`supersede`); a run that is
    // working, or one whose action has an unknown outcome, still holds the message until it ends.
    const interrupted = turnStatus === 'interrupted';
    const request: DesignerRequest = { sessionId, attachmentIds: ids,
      ...(adding ? { knowledge: { index: knowledgeIndex!, documents: named }, typed: draft.current } : {}),
      // the cue after the typed words is Studio's (`platform_text`); what the person typed stays theirs
      body: { input: adding ? `${draft.current}\n${cue}` : draft.current, ...(adding ? { platform_text: cue } : {}),
        request_key: crypto.randomUUID(), ...(refs.length ? { attachment_refs: refs } : {}),
        ...(interrupted ? { supersede: true } : {}) } };
    if (runId && terminalRun !== runId && !interrupted) {
      draft.current = ''; setText(''); setQueued(entries => [...entries, request]);
      attachments.consume(ids);
    } else { void transmit(request); }
  }
  useEffect(() => {
    // Ported from hermes-agent@0a374d167
    // apps/desktop/src/app/chat/composer/hooks/use-composer-queue.ts:runDrain:
    // one drain owns the send; remove only after acknowledgment.  sends
    // after canonical terminal state, never steers or retries uncertain writes.
    if (!switching && !workStarting && historyReady && modeReady && queued[0]?.sessionId === sessionId && terminalRun === runId && !error && !attempt.current) void transmit(queued[0]);
  }, [queued, terminalRun, runId, error, historyReady, modeReady, sessionId, switching, workStarting]);
  useEffect(() => {
    if (wantSend && modeReady && (historyReady || attempt.current) && !inFlight.current && !switching && !workStarting && !attachments.uploading) send();
  }, [wantSend, modeReady, historyReady, switching, workStarting, attachments.uploading]);
  function settled(result: RunResult) {
    if (result.run_id !== runId || !runOutcome(result.status).terminal) return;
    // The turn ended: read the index again, then say what of the documents it carried is not in it.
    void knowledge.refetch().then(read => { if (current() && !read.isError) setIndexChecked(result.run_id); });
    setTerminalRun(result.run_id); void history.refetch(); void pageChoice.refetch(); if (proposal.data) void proposal.refetch();
  }
  const canStartWork = () => current() && binding.current.sessionId === sessionId && binding.current.runId === runId
    && !inFlight.current && !attempt.current && !switchingRef.current && historyReady && modeReady
    && queued.length === 0 && !attachments.uploading;
  const work: WorkControls = {
    disabled: sending || switching || workStarting || !historyReady || !modeReady || Boolean(attempt.current)
      || queued.length > 0 || attachments.uploading,
    canStart: canStartWork, onBusy: workBusy,
    onSubmit: async request => {
      if (!canStartWork() || request.sessionId !== sessionId) throw new Error(t('studio.workChanged'));
      await transmit(request, true);
    },
  };
  function reviewBlueprint() {
    setMobilePane('agent');
    const key = blueprintChanges[0];
    if (key) requestAnimationFrame(() => document.getElementById(`blueprint-${key}`)?.scrollIntoView({
      block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    }));
  }
  // Under the last saved message of the run that mapped the site, always the same place in the conversation (so a new turn never
  // moves it and its state is kept); a run that left no message of its own anchors it under the last message when it is the latest.
  // when the brain re-ticked the card in a later turn (the person answered it in words), it moves under that turn's reply and
  // starts again from the new ticks (its key names the pick), so the button the person presses is the one for what they now see.
  const choicePick = pageChoice.data?.pick ?? null;
  const choiceRun = choicePick?.run_id ?? pageChoice.data?.run_id;
  const saved = history.data?.messages ?? [];
  const choiceAnchor = choiceRun ? ([...saved].reverse().find(message => message.id.startsWith(`${choiceRun}:`))
    ?? (history.data?.latestRunId === choiceRun ? saved.at(-1) : undefined))?.id : undefined;
  // The card's button waits for what handOff itself needs (it refuses otherwise): the conversation and mode read, no turn on screen that has
  // not settled, nothing queued or being sent. `loading` is "not known yet", `working` is a turn the designer is still on.
  // The run on screen is one the platform started (the host marks it in the saved conversation) and it has not ended.
  const platformRunning = Boolean(runId) && terminalRun !== runId
    && Boolean(history.data?.messages.some(message => message.event !== undefined && message.id.startsWith(`${runId}:`)));
  const handOffWait: 'ready' | 'loading' | 'working' = !historyReady || !modeReady || (runId && terminalRun !== runId && turnStatus === '') ? 'loading'
    : (runId && terminalRun !== runId) || sending || switching || workStarting || queued.length > 0 ? 'working' : 'ready';
  // the API key cards the designer opened and has not withdrawn: what a pasted key's card offers to use it for
  const keyNeeds = (history.data?.messages ?? []).flatMap(message => message.credentialRequest && !message.credentialWithdrawn ? [message.credentialRequest] : []);
  const choiceCard = pageChoice.data ? <div data-card={pageChoice.data.selection === null ? 'pages' : undefined}>
    <PageChoiceCard key={`${pageChoice.data.call_id}:${choicePick ? `${choicePick.run_id}:${choicePick.call_id}` : ''}`} workspaceId={workspaceId} choice={pageChoice.data} handOff={handOff} wait={handOffWait} onOffer={setOfferedPages} /></div> : null;
  // A plan whose run has no saved message here still gets its card, after the conversation, never no card at all.
  const choiceUnanchored = Boolean(choiceCard && history.data && choiceAnchor === undefined);
  // Under the attached files: the tick for what it may add, and one line for each reason a file is left out of the knowledge.
  const attachedFiles = attachments.entries.filter(entry => entry.catalog && entry.name !== PASTED_NAME).map(entry => ({ name: entry.catalog!.name, ref: entry.catalog!.artifact_ref }));
  const knowledgeSplit = splitForKnowledge(attachedFiles, knowledge.data?.sources ?? [], knowledge.data?.index ?? '');
  const panel = proposalVisible && advanced;
  const desktopSheetEligible = !advanced && breakpoint === 'desktop';
  const desktopCanvas = proposalVisible && desktopSheetEligible;
  const keyCards = new Set((history.data?.messages ?? []).flatMap(message => message.credentialRequest && !message.credentialWithdrawn ? [message.credentialRequest.ref] : []));
  const sheetTargets = openTargets.some(target => target === 'golive' || target === 'version' || target === 'trouble');
  const unkeyedSources = (reviewFacts?.sources ?? []).some(item => item.state === 'pending' && !(item.kind === 'connection' && keyCards.has(item.key)));
  const hasArtifact = built || reviewFacts?.spec != null || reviewFacts?.draft != null || unkeyedSources || sheetTargets || resumingTry;
  const hadArtifact = useRef(hasArtifact);
  useEffect(() => {
    if (hasArtifact && !hadArtifact.current) setSheetOverride(null);
    hadArtifact.current = hasArtifact;
  }, [hasArtifact]);
  const sheetOpen = desktopSheetEligible && (sheetOverride === 'open' || (sheetOverride !== 'folded' && hasArtifact));
  const sheetShown = proposalVisible && sheetOpen;
  useEffect(() => {
    if (!desktopCanvas) return;
    const onJump = (event: Event) => {
      const target = (event as CustomEvent<Target>).detail;
      const dest: SheetTab = target === 'key' ? 'knowledge' : 'tests';
      flushSync(() => { userPickedTab.current = true; setSheetOverride('open'); setSheetTab(dest); });
    };
    window.addEventListener(jumpToCardEvent, onJump);
    return () => window.removeEventListener(jumpToCardEvent, onJump);
  }, [desktopCanvas]);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const pendingStagedFiles = useRef<File[]>([]);
  useEffect(() => {
    if (!historyReady || !modeReady) return;
    const carried = [...takeStagedHomeFiles(), ...pendingStagedFiles.current.splice(0)];
    if (carried.length === 0) return;
    void attachmentsRef.current.add(carried);
    if (!draft.current.trim()) {
      const prompt = t('studio.stagedFromSheet');
      draft.current = prompt;
      setText(prompt);
    }
  }, [historyReady, modeReady, t]);
  const askFix = (note: string) => { setText(note); composer.current?.focus(); };
  const [chatDropping, setChatDropping] = useState(false);
  const stageFilesToBrain = (files: File[], fromSheet = false) => {
    if (files.length === 0) return;
    if (historyReady && modeReady) void attachments.add(files);
    else pendingStagedFiles.current.push(...files);
    if (fromSheet && !draft.current.trim()) {
      const prompt = t('studio.stagedFromSheet');
      draft.current = prompt;
      setText(prompt);
    }
    requestAnimationFrame(() => composer.current?.focus());
  };
  const leftLine = (why: LeftOut['why'], key: MessageKey) => {
    const names = knowledgeSplit.left.filter(item => item.why === why).map(item => item.name);
    if (names.length === 0) return null;
    if (why === 'csv' && desktopCanvas) {
      return <div key={why} className="attach-csv-inline">
        <p className="attach-knowledge-left" dir="auto">{t(key, { names: names.join(', ') })}</p>
        <Button variant="quiet" onClick={() => { userPickedTab.current = true; setSheetOverride('open'); setSheetTab('knowledge'); }}>{t('studio.chooseCsvColumns')}</Button>
      </div>;
    }
    return <p key={why} className="attach-knowledge-left" dir="auto">{t(key, { names: names.join(', ') })}</p>;
  };
  const knowledgeExtra = <>
    {knowledgeSplit.add.length > 0 && <label className="attach-knowledge">
      <input type="checkbox" checked={addToKnowledge} onChange={event => setAddToKnowledge(event.target.checked)} />
      <span>{t('studio.addToKnowledge')}</span></label>}
    {/* Proof round 1, bug 6: the box starts ticked, so a click unticks it; an unticked box says what that means, beside it */}
    {knowledgeSplit.add.length > 0 && !addToKnowledge && <p className="attach-knowledge-left" dir="auto" role="status">{t('studio.knowledgeOff')}</p>}
    {leftLine('csv', 'studio.knowledgeLeftCsv')}{leftLine('json', 'studio.knowledgeLeftJson')}{leftLine('same', 'studio.knowledgeLeftSame')}
  </>;
  return <div className={`designer-studio flex min-h-0 flex-1${proposalVisible ? '' : ' designer-studio--pane'}${panel || !proposalVisible ? '' : ' designer-studio--talk'}${sheetShown ? ' designer-studio--split' : ''}`} data-mobile-pane={panel ? mobilePane : 'chat'}>
    {panel && <div className="blueprint-mobile-tabs"><div className="blueprint-mobile-track" role="tablist" aria-label="Design view">
      {(['chat', 'agent'] as const).map(pane => <button type="button" key={pane} role="tab" aria-selected={mobilePane === pane} className="ui-segmented__item"
        aria-controls={`designer-${pane}-pane`} onClick={() => setMobilePane(pane)}>{pane === 'chat' ? t('studio.paneChat') : t('studio.paneAgent')}</button>)}
    </div></div>}
    <aside
      id="designer-chat-pane"
      aria-label="Design conversation"
      data-dropping={chatDropping ? 'true' : undefined}
      className="designer-conversation studio-pane flex w-[56%] flex-none flex-col border-e"
      onDragOver={event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        if (!chatDropping) setChatDropping(true);
      }}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setChatDropping(false);
      }}
      onDrop={event => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        setChatDropping(false);
        stageFilesToBrain(Array.from(event.dataTransfer.files), false);
      }}
    >
      {/* Agent page track, design C: the brain has a face and says which agent it is focused on. */}
      <header className="studio-pane-header flex items-center gap-3 border-b px-4 py-3">
        <AgentAvatar size={32} label="" />
        {/* Re-score 2026-12-02, item 8: one name for one actor ("Your designer", as its bubbles say); on the agent's page its title already
            names the agent, so the focus chip is shown only where the page does not. */}
        <div className="studio-pane-heading"><div className="studio-pane-title">{t('studio.paneTitle')}</div>
          {agentTitle !== null && !agentPage && <div className="studio-focus" dir="auto"><span className="studio-focus-chip bidi-auto">{t('studio.focused', { name: agentTitle })}</span></div>}</div>
        {desktopCanvas && !sheetShown && <Button variant="quiet" className="studio-sheet-toggle" onClick={() => {
          userPickedTab.current = true;
          setSheetOverride('open');
          setSheetTab(hasArtifact ? 'tests' : 'knowledge');
        }}><PanelRightOpen aria-hidden="true" />{t(hasArtifact ? 'sheet.open' : 'sheet.openInspector')}</Button>}
      </header>
      <div className="designer-conversation-scroll flex flex-1 flex-col gap-3 overflow-y-auto p-4">
        {history.isLoading && <Loader label={t('studio.loadingConversation')} />}
        {history.isError && <ErrorState title={t('studio.conversationUnavailable')} description={t('studio.conversationUnavailableText')}>
          <Button onClick={() => void history.refetch()}>{t('studio.retryConversation')}</Button></ErrorState>}
        {history.data?.messages.length === 0 && !sentText && <p>{t('studio.hello')}</p>}
        {history.data?.messages.map(message => <Fragment key={message.id}>{message.credentialRequest
          ? <div key={message.id} {...(message.credentialWithdrawn ? {} : { 'data-card': 'key' })}><CredentialCard need={message.credentialRequest} withdrawn={message.credentialWithdrawn === true}
            extra={message.credentialWithdrawn ? null : <KeySkip workspaceId={workspaceId} sourceKey={message.credentialRequest.ref} />} /></div>
          // P29: an answered or passed-over question card stays as a read-only record; the run on screen shows its own card live.
          : message.questionCard ? (message.id.startsWith(`${runId}:`) ? null
            : <AnsweredQuestions key={message.id} answer={message.questionCard.answer} reply={message.questionCard.reply} />)
          // P59: a build card the client decided stays as a read-only record of the decision, in the history of its run.
          : message.buildRecord ? <BuildCardRecord key={message.id} record={message.buildRecord} decisionShown={!echoed.has(message.id)} />
          // the designer's own checklist, as its latest call in that run left it; its current line turns while that run works
          : message.checklist ? <DesignerChecklist key={message.id} items={message.checklist}
            working={Boolean(runId) && terminalRun !== runId && message.id.startsWith(`${runId}:`) && turnStatus !== 'interrupted'} />
          // RF-21: the designer's own turn after a self-test inside the autopilot window: a platform event, never shown as the client's words
          : message.event === 'autopilot_wake' ? <p key={message.id} className="studio-event" role="note">{t('studio.autopilotWoke')}</p>
          // the designer's own turn after a build: it goes on testing and improving the version the client can already use
          : message.event === 'improve_after_build' ? <p key={message.id} className="studio-event" role="note">{t('studio.improveAfterBuild')}</p>
          // the designer's own turn because the live agent got new raised or flagged answers
          : message.event === 'improve_on_feedback' ? <p key={message.id} className="studio-event" role="note">{t('studio.improveOnFeedback')}</p>
          // a record line the host made from its own records (a click of the person's, a reading), never from anyone's words
          : message.record ? <RecordLineNote key={message.id} line={message.record} />
          : message.who === 'you' && isBrief(startBrief, message.text) ? <BriefMessage key={message.id} kept={startBrief!} />
          : <Fragment key={message.id}><Card className={`studio-msg studio-msg--${message.who === 'you' ? 'you' : 'designer'}`} aria-label={message.who === 'you' ? 'Your message' : 'Designer message'}>
          <p className="studio-who">{message.who === 'you' ? t('studio.you') : t('studio.designerName')}</p>
          <StreamingMarkdown text={message.who === 'you' ? showPastedKeys(message.text, label => isolate(t('pastedKey.inline', { label: isolate(label) }))) : message.text} />
          {/* Proof round 1, bug 4: the files the person attached, by name; their text is the model's copy and never part of the bubble */}
          {message.who === 'you' && message.attachments && <ul className="studio-files" aria-label={t('studio.filesAttached')}>
            {message.attachments.map((name, index) => <li key={`${index}:${name}`} className="studio-file-chip"><Paperclip aria-hidden="true" strokeWidth={1.75} />
              <span dir="auto" className="bidi-auto">{name}</span></li>)}</ul>}
        </Card>
          {/* a key the person pasted was moved into their vault before the message was kept; its card offers Use or Delete */}
          {message.who === 'you' && pastedKeysIn(message.text).map(found => <PastedKeyCard key={found.ref} label={found.label} pastedRef={found.ref} needs={keyNeeds} />)}
        </Fragment>}{message.id === choiceAnchor && choiceCard}</Fragment>)}
        {choiceUnanchored && choiceCard}
        {/* A 403 is the owner-only rule (not a passing failure), so it gets its own words and no Retry that could never work. */}
        {pageChoice.isError && !pageChoice.data && !pageChoice.isFetching && (pageChoice.error instanceof ApiFixError && pageChoice.error.status === 403
          ? <ErrorState title={t('pageChoice.unavailable')} description={t('pageChoice.forbiddenText')} />
          : <ErrorState title={t('pageChoice.unavailable')} description={t('pageChoice.unavailableText')}>
            <Button onClick={() => void pageChoice.refetch()}>{t('pageChoice.retry')}</Button></ErrorState>)}
        {sentText && !history.data?.messages.some(message => message.who === 'you'
          && (message.id.startsWith(`${runId}:`) || (submitted.runId !== runId && message.text === sentText))
          // the kept message has a reference where a pasted key was, so it is no longer the text that was sent
          && (message.text === sentText || pastedKeysIn(message.text).length > 0))
          && (isBrief(startBrief, sentText) ? <BriefMessage kept={startBrief!} />
            : <Card className="studio-msg studio-msg--you" aria-label="Your message"><p className="studio-who">{t('studio.you')}</p><StreamingMarkdown text={sentText} /></Card>)}
        {runId && <DesignerTurn key={runId} workspaceId={workspaceId} runId={runId} onSettled={settled} onStatus={setTurnStatus} onTryAgain={retryFailed} runParameter={agentPage ? 'brain_run' : 'run'}
          onChecklist={() => { void history.refetch(); }}
          sessionId={sessionId} authRevision={authRevision} work={work} readTotal={held?.runId === runId ? held.documents.length : undefined}
          onRequestChanges={note => { setText(note); composer.current?.focus(); }}
          canonicalTexts={history.data?.messages.filter(message => message.who === 'designer' && message.id.startsWith(`${runId}:`)).map(message => message.text) ?? []}
          onCommitted={event => { if (event.build) setAcknowledged(old => old.run !== runId || old.before === null
            || old.events.some(item => item.approvalId === event.approvalId) ? old : { ...old, events: [...old.events, event] }); }} />}
        <SelfTestProgress workspaceId={workspaceId} />
        {/* On mobile/tablet (<1024px) or when the desktop Origami Sheet is manually folded, cards stay inline so nothing is unreachable. */}
        {!sheetOpen && <>
          <DraftCard workspaceId={workspaceId} ready={handOffWait === 'ready' && !error} onAsk={async request => { await handOff(request); }} />
          <SourcesCard workspaceId={workspaceId} keyCards={keyCards} />
          <TestReportCard workspaceId={workspaceId} onAskFix={askFix} />
          <SelfTestNotice workspaceId={workspaceId} latestRunId={history.data?.latestRunId ?? ''} idle={handOffWait === 'ready' && !error && !attempt.current} onContinue={continueAfterSelfTest} />
          {tryCard && <TryCard workspaceId={workspaceId} />}
          <GoLiveCard workspaceId={workspaceId} />
          <WeeklyCard workspaceId={workspaceId} />
        </>}
        {unread && <div className="docs-unread" role="group" aria-label={t('studio.unreadGroup')}>
          <p>{t(unread.documents.length === 1 ? 'studio.unreadOne' : 'studio.unreadMany', { n: number(unread.documents.length) })}</p>
          <Button variant="primary" disabled={reading || handOffWait !== 'ready' || Boolean(error)} onClick={() => void readNow()}>
            {t(unread.documents.length === 1 ? 'studio.readNowOne' : 'studio.readNowMany', { n: number(unread.documents.length) })}</Button>
        </div>}
        {queued.some(entry => entry.sessionId !== sessionId) && <p role="status">{t('studio.held')}</p>}
        {queued.length > 0 && <ul aria-label="Queued messages">{queued.map(entry => <li key={entry.body.request_key}>
          <p>{t('studio.queued')}</p><StreamingMarkdown text={entry.body.input} /></li>)}</ul>}
        {error && <div data-card="trouble"><ErrorState title={t('studio.notConfirmed')} description={error}>
          <Button disabled={sending || !modeReady} onClick={() => void send()}>{t('studio.retrySend')}</Button></ErrorState></div>}
        {panel && <BlueprintChanges changes={blueprintChanges} review={reviewBlueprint} />}
        <div ref={endRef} />
      </div>
      {/* the person's background tasks, each with Pause or Resume and Stop; nothing is drawn when there are none. */}
      <BackgroundTasks authRevision={authRevision} simpleTalk={Boolean(agentPage) && !advanced} built={built} />
      <AttachmentComposer compact state={attachments} disabled={sending || workStarting || !historyReady || !modeReady}
        extra={knowledgeIndex !== null ? knowledgeExtra : null} />
      {knowledgeNote && <p role="alert" className="attach-knowledge-note">{knowledgeNote}</p>}
      {/* REVIEW.md Phase B, B2: the mode toggle and the message box are one dock. On a phone the dock sticks to the bottom of what
          scrolls, above the bottom bar, so the person never scrolls to find the box. */}
      {/* A tap on a button in the dock (Chat | Work, Send) must not take the focus from the message box, and must not give the dock any
          focus of its own: on a phone the bottom bar is hidden by the box's focus alone (index.css), so a focus change here would move the
          dock under the finger and the tap would land on nothing (spec 05.25). The keyboard still reaches every button. */}
      <div className="studio-dock" ref={dock} onMouseDown={event => { if ((event.target as Element).closest('button')) event.preventDefault(); }}>
      {/* Slice 3: every card that waits for the person, one chip each; a chip jumps to its card and decides nothing. */}
      <NeedsDock workspaceId={workspaceId} />
      {/*  / 05.27: a view changes what is shown, never what the person may do. Chat | Work is an Advanced control (UI review 2026-11-29,
          quick win 4): in Simple view the brain's own "this needs Work mode" card (SwitchToWork) is the way to Work. */}
      {advanced && <SessionModeControl workspaceId={workspaceId} sessionId={sessionId}
        disabled={sending || workStarting || Boolean(attempt.current)}
        activeRun={runId ? { runId, settled: terminalRun === runId } : undefined}
        onSwitching={value => { switchingRef.current = value; setSwitching(value); }} />}
      {/* Simple view has no mode switch, but a failed read of the mode still blocks Send: say so, with the way to try again. */}
      {!advanced && mode.isError && <div role="alert" className="ui-error">
        <p>{host.phrase(mode.error.message)}</p><Button onClick={() => void mode.refetch()}>{t('mode.tryAgain')}</Button></div>}
      {/* The platform's own run (the autopilot's wake after a self-test) holds the session: said before the person sends, as the host's 409 would say
          after. A message sent meanwhile waits in the queue and goes once, when that run ends. */}
      {platformRunning && <p role="status" className="studio-wait">{t('studio.platformRunWait')}</p>}
      {offeredPages !== null && offeredPages > 0 && text.trim() !== '' && <p role="status" className="page-choice-hint">
        <span>{t('pageChoice.hint', { read: t(offeredPages === 1 ? 'pageChoice.read.one' : 'pageChoice.read.other', { n: offeredPages }) })}</span>
        <a href={`#${PAGE_CHOICE_CARD_ID}`} onClick={event => { event.preventDefault(); document.getElementById(PAGE_CHOICE_CARD_ID)?.scrollIntoView({ block: 'start', behavior: 'smooth' }); }}>{t('pageChoice.hint.jump')}</a></p>}
      <form className="studio-composer flex gap-2 border-t p-4"
        onSubmit={event => { event.preventDefault(); void send(); }}>
        {/* Design kit v2 brain chat box: the aura light travels round the box; faster while you type, fastest while the brain works. */}
        <div className="beam studio-beam" data-state={sending || (runId && terminalRun !== runId) ? 'thinking' : undefined}><div className="beam-inner studio-beam-inner">
        <AttachButton state={attachments} disabled={sending || workStarting || !historyReady || !modeReady} />
        <textarea ref={composer} value={text} onChange={event => setText(event.target.value)} onPaste={attachments.onPaste} aria-label="Message your designer"
          placeholder={t('studio.composerPlaceholder')}
          onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send(); } }}
          className="studio-composer-input h-14 flex-1 resize-none border" />
        <Button type="submit" variant="ai" onMouseDown={event => event.preventDefault()} disabled={sending || switching || workStarting || attachments.uploading || wantSend || !text.trim() || sendBlocked}><ArrowUp aria-hidden="true" />{t('studio.send')}</Button>
        </div></div>
      </form>
      {/* A tooltip is invisible on a touch screen: the short limits stay in sight under the box (the full list is the paperclip's description). */}
      <p className="attach-hint" aria-hidden="true">{t('attach.hint', { n: attachments.maxFiles })}</p>
      </div>
    </aside>
    {/* Adaptive Proposal 2 (Live Artifact Canvas): pure single-column chat on quiet arrival; 45% chat + 55% Living Origami Sheet once active.
        Kept mounted with `hidden={!proposalVisible}` while visiting Settings/Conversations so unsent Try drafts survive across tabs. */}
    {sheetOpen && <OrigamiSheet hidden={!proposalVisible} workspaceId={workspaceId} sessionId={sessionId} tab={sheetTab}
      onTabChange={next => { userPickedTab.current = true; setSheetTab(next); }}
      onFold={() => setSheetOverride('folded')} built={built} testCounts={testCounts} tryCard={tryCard} focusTryTick={focusTryTick}
      onOpenTryClick={() => { userPickedTab.current = true; setSheetTab('try'); setFocusTryTick(value => value + 1); }}
      keyCards={keyCards} handOffReady={handOffWait === 'ready' && !error} onHandOff={handOff} canHandOff={handOffReady}
      latestRunId={history.data?.latestRunId ?? ''} selfTestIdle={handOffWait === 'ready' && !error && !attempt.current}
      onContinueSelfTest={continueAfterSelfTest} onAskFix={askFix} onStageFiles={files => stageFilesToBrain(files, true)} />}
    {panel && <section id="designer-agent-pane" className="designer-proposal flex min-w-0 flex-1 flex-col gap-3.5 overflow-y-auto p-5">
      <SpecReviewCard decisions={false} workspaceId={workspaceId} onAsk={note => { setText(note); composer.current?.focus(); }}
        attached={attachments.entries.flatMap(entry => entry.catalog ? [entry.catalog.name] : [])} />
      <Blueprint data={blueprint.data} loading={blueprint.isFetching} error={blueprint.isError}
        refresh={() => { void blueprint.refetch(); }} workspaceId={workspaceId}
        working={Boolean(runId && terminalRun !== runId && turnStatus !== 'interrupted' && turnStatus !== 'needs_reconciliation')} />
      <KnowledgeCard workspaceId={workspaceId} sessionId={sessionId} handOff={handOff} canHandOff={handOffReady} showReads={!agentPage} />
      <Card aria-label="Saved design proposal">
        <h3>{t('studio.proposalCard')}</h3>
        {proposal.isLoading ? <Loader label={t('studio.proposalLoading')} />
          : proposal.isError ? <ErrorState title={t('studio.proposalUnavailable')}>
            <Button onClick={() => void proposal.refetch()}>{t('studio.proposalRetry')}</Button></ErrorState>
          : proposal.data ? <StreamingMarkdown text={proposal.data} /> : <p>{t('studio.proposalNone')}</p>}
        <p>{t('studio.proposalNote')}</p>
      </Card>
    </section>}
  </div>;
}

type Acknowledged = { run: string; before: ReadonlySet<string> | null; events: ApprovalDecisionCommitted[] };

/** P59 with D12: the live turn keeps its acknowledged decision line, which holds keyboard focus; the history's record of the same
 * decision then shows its facts without saying the decision again. Records of the run on screen that arrived after this page
 * first read them are matched to the build decisions it acknowledged by kind and count, newest first, never by their words (a
 * language switch changes those). A request for changes leaves no record (the host keeps none for a superseded card), so it
 * matches nothing. A reload, or another run, acknowledges nothing, so every record says its decision as before. */
function echoedRecords(messages: ReadonlyArray<DesignerMessage>, runId: string, acknowledged: Acknowledged): Set<string> {
  const echoed = new Set<string>();
  if (!runId || acknowledged.run !== runId || acknowledged.before === null) return echoed;
  const left = { approved: 0, declined: 0 };
  for (const event of acknowledged.events) {
    if (event.decision === 'approve' || event.decision === 'approve_for_session') left.approved++;
    else if (event.decision === 'deny') left.declined++;
  }
  for (const message of [...messages].reverse()) {
    if (!message.buildRecord || !message.id.startsWith(`${runId}:`) || acknowledged.before.has(message.id)
      || left[message.buildRecord.decision] === 0) continue;
    left[message.buildRecord.decision]--;
    echoed.add(message.id);
  }
  return echoed;
}

function DesignerTurn({ workspaceId, runId, onSettled, onStatus, onTryAgain, canonicalTexts, onCommitted, onRequestChanges, runParameter, sessionId, authRevision, work, readTotal, onChecklist }: {
  workspaceId: string; runId: string; onSettled: (result: RunResult) => void; canonicalTexts: string[];
  /** a new `update_checklist` call of this turn was seen live: the saved conversation already holds it (the call is stored before it
   * runs), so reading it again shows the new list. */
  onChecklist: () => void;
  /** The documents this turn was handed to read, when this page handed them over ("Reading 3 of 8"). */
  readTotal?: number;
  onCommitted: (event: ApprovalDecisionCommitted) => void;
  onStatus: (status: string) => void; onTryAgain: () => void;
  sessionId: string; authRevision: number; work: WorkControls;
  onRequestChanges: (note: string) => void;
  runParameter: string;
}) {
  const t = useText();
  const { language } = useLanguage();
  const view = useKernelRun(workspaceId, runId, designerClient.result);
  // Slice 2: the step the designer is on and when its turn started, for the status strip (the run's own stream, in words).
  const publishTurn = useTurnStore(state => state.publish);
  const runningTool = [...view.tools].reverse().find(tool => tool.state === 'running');
  // Re-score item 8: a step with no words of its own is just "Working", which the strip already says ("Working: Working" otherwise)
  const stepLabel = runningTool ? toolLabelIn(language, runningTool, true) : null;
  const stepWords = stepLabel !== null && stepLabel !== t('run.activity.working') ? stepLabel : null;
  const startedAt = useRef<number | null>(null);
  const liveNow = view.result ? !runOutcome(view.result.status).terminal : false;
  if (liveNow && startedAt.current === null) startedAt.current = Date.now() - view.headStartMs;
  useEffect(() => { publishTurn(workspaceId, { runId, step: stepWords, startedAt: startedAt.current }); }, [workspaceId, runId, stepWords, liveNow, publishTurn]);
  // 05.26: the blueprint tiles read this turn's live tool frames; they never open a second stream for the run.
  useEffect(() => { publishRunTools(runId, view.tools); }, [runId, view.tools]);
  useEffect(() => () => publishRunTools(runId, null), [runId]);
  // one read of the saved conversation per checklist call seen live (its id, by the exact tool name), never per frame.
  const checklistCalls = view.tools.filter(tool => tool.tool === 'update_checklist' && tool.state !== 'refused').map(tool => tool.tool_call_id).join(',');
  const checklistCallback = useRef(onChecklist);
  checklistCallback.current = onChecklist;
  useEffect(() => { if (checklistCalls) checklistCallback.current(); }, [checklistCalls]);
  const approvalIds = view.result?.pending_approvals ?? [];
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const stoppingRef = useRef(false);
  const settledRef = useRef('');
  const callback = useRef(onSettled);
  callback.current = onSettled;
  const statusCallback = useRef(onStatus);
  statusCallback.current = onStatus;
  useEffect(() => { statusCallback.current(view.result?.status ?? ''); }, [view.result?.status]);
  useEffect(() => {
    if (view.result && runOutcome(view.result.status).terminal && settledRef.current !== runId) {
      settledRef.current = runId; callback.current(view.result);
    }
  }, [view.result, runId]);
  // brand.md 15.4: a hidden tab shows "Needs you" while the brain waits for the person (an approval, or its questions) and "Done" once a run
  // that was live in this card has finished. Opening an old, finished turn (its questions included) says nothing.
  const wasLive = useRef(false);
  const saved = view.result;
  const terminal = saved ? runOutcome(saved.status).terminal : false;
  if (saved && !terminal) wasLive.current = true;
  const askingQuestions = wasLive.current && saved?.status === 'completed' && saved.output !== null && typeof saved.output === 'object' && 'questions' in saved.output;
  useTabStatus(!saved ? 'idle' : (!terminal && approvalIds.length > 0) || askingQuestions ? 'attention'
    : terminal && wasLive.current && saved.status === 'completed' ? 'done' : 'idle',
  { done: t('shell.tab.done'), attention: t('shell.tab.attention') });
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
  const outcome = runOutcome(data.status, { output: data.output, partial: data.partial,
    reason: data.limit_reason, unresolvedOperations: data.unresolved_operations, source: 'result_get' });
  const questions = data.status === 'completed' && data.output !== null && typeof data.output === 'object' && 'questions' in data.output;
  const original = keptWorkInput(data, sessionId);
  const live = unsavedText(view.text, canonicalTexts);
  const unsavedFinal = typeof outcome.content === 'string' ? unsavedText(outcome.content, canonicalTexts) : '';
  const capability = requiredWork(data);
  // M1: an open approval card means the run is waiting for it, whatever the saved status last said.
  const asking = !outcome.terminal && approvalIds.length > 0;
  // M5: an interrupted run is not working, so it shows neither the working line's timer nor Stop; it offers Resume (below).
  const idle = data.status === 'interrupted';
  // A completed turn is not a second message: its reply is already above, so what is left is one folded line under it ("2 steps · 3s · Saved") that opens
  // to the steps. Everything that needs the person or must not be hidden keeps its card: an approval, the switch to Work, text the saved
  // conversation does not hold yet, a saved result that could not be read, and any step that did not end done (failed, refused, or cut off in a
  // turn the saved record does not call completed: a folded "2 steps · Saved" would hide it; `foldableSteps`). So does every status but Done.
  // A turn that ends in a question folds its activity too: the question (QuestionRun) stays in plain sight under the line, with no
  // "Designer · Done · Saved" bubble of its own around it.
  const folded = data.status === 'completed' && outcome.terminal && !(original && capability) && (questions || !unsavedFinal) && !view.error
    && approvalIds.length === 0 && foldableSteps(view.tools, data.status);
  // The same tree either way (one RunActivity, so its clock and rows are not lost when the turn ends); folded only strips the card and the lines.
  return <Card className={folded ? 'studio-turn-folded' : 'studio-msg studio-msg--designer'} aria-label={folded ? undefined : 'Designer response'}>
    {!folded && <p className="studio-who">{t('studio.designerName')}</p>}
    {(folded || (!idle && (!outcome.terminal || view.tools.length > 0))) && <RunActivity brain tools={view.tools} status={data.status}
      connected={view.connection === 'open'} checking={view.checking} waiting={asking} headStartMs={view.headStartMs} readTotal={readTotal}
      fold={folded ? { saved: outcome.saved ? <SavedBadge status={data.status} /> : null } : undefined} />}
    {!folded && (outcome.terminal || !['admitted', 'running', 'waiting_approval'].includes(data.status))
      && <p role="status" className="studio-status"><span>{statusWords(t, data.status, data.limit_reason, outcome.text)}</span> {outcome.saved && <SavedBadge status={data.status} />}</p>}
    <div data-card={['failed', 'limit_reached', 'needs_reconciliation', 'interrupted'].includes(data.status) ? 'trouble' : undefined}>
      <RunOutcomeNotice runId={runId} status={data.status} failure={view.failure} reason={view.failureReason} limit={data.limit_reason} onTryAgain={onTryAgain} onResumed={view.retry} /></div>
    {view.error && <ErrorState title={t('studio.savedUnavailable')}><Button onClick={view.refresh}>{t('studio.retryTurn')}</Button></ErrorState>}
    {view.connection === 'lost' && !outcome.terminal && !idle && <ErrorState title={t('studio.connectionLost')}>
      <Button onClick={view.retry}>{t('studio.retryConnection')}</Button></ErrorState>}
    <div data-card={asking ? 'build' : undefined}><NativeApprovals runId={runId} approvalIds={approvalIds} onRefresh={view.refresh} onRequestChanges={onRequestChanges} onCommitted={onCommitted} /></div>
    {questions && <div data-card="question"><QuestionRun initialRunId={runId} embedded runParameter={runParameter} /></div>}
    {original && capability && !view.error && <SwitchToWork key={runId} {...work}
      original={original} capability={capability} workspaceId={workspaceId} authRevision={authRevision} />}
    {/* N4: the words the conversation already holds as saved cards (read again mid-turn) are not shown a second time in this card. */}
    {live && !outcome.terminal && <StreamingMarkdown text={live} />}
    {/* a run still going (waiting for its approval, say) saves what it said so far as its partial: the same words the live text holds,
        so the partial shows only when nothing streamed (a reload) or the run has ended (stop 18: the closing sentence twice) */}
    {!questions && unsavedFinal && (outcome.terminal || !live) && <StreamingMarkdown text={unsavedFinal} />}
    {!outcome.terminal && !idle && <Button variant="danger" disabled={stopping || view.stopping} onClick={() => void stop()}>{stopping || view.stopping ? t('run.stopping') : t('run.stop')}</Button>}
    {stopError && <ErrorState title={stopError} />}
  </Card>;
}
