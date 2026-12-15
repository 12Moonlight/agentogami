import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AgentAvatar } from '@agentogami/brand';
import { ArrowRight, CircleAlert, ExternalLink } from 'lucide-react';
import { testOf, type ReviewCard } from '../api/designerFlowClient';
import { readNext, type AgentNext } from '../api/nextClient';
import { teamChatPath } from '../api/goLiveClient';
import { liveInboxClient } from '../api/liveInboxClient';
import type { DayLimit } from '../api/generated';
import { readNumbers } from '../api/conversationsClient';
import { useLiveView } from './LivePanel';
import { paymentNeededEvent, type PaymentNeeded } from '../api/paymentNeeded';
import { useLiveSlot } from '../hooks/useLiveSlot';
import { outOfCredits, usePaymentState } from '../api/paymentState';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { isAuthFailure } from './SignInNeeded';
import { useTurnFacts } from '../store/turnFacts';
import { useLanguage, useText, type MessageKey } from '../i18n';
import { elapsed } from './RunActivity';
import { cardShown, jumpToCard } from './cardJump';
import { besideHeader, keptForAgent, nextStep, openCards, type StripFacts, type Target, type Words } from './nextStep';
import { KEEP_ON_PHONE } from './testWords';
import { Badge, Button } from './ui/primitives';
import './StatusStrip.css';

const DAY_LIMIT_READ_MS = 30_000;   // How often a live agent stopped at its day limit is read again
const TROUBLE: Record<string, StripFacts['trouble']> = { failed: 'failed', limit_reached: 'limit', needs_reconciliation: 'unknown', interrupted: 'interrupted' };

/** The review card's own polling rule (SpecReviewCard): while a self-test runs, every 3 s; a built version not clicked live, every 15 s. */
export function reviewInterval(card: ReviewCard | undefined): number | false {
  if (!card || card.spec === null || card.deliver.clicked) return false;
  if (card.deliver.available && ['passed', 'issues', 'not_run'].includes(testOf(card).state)) return false;
  return card.gates === null || card.self_test ? 3000 : 15000;
}

const GOING = new Set(['starting', 'waiting', 'stopping']);
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'limit_reached']);
/** True when the designer's latest run has ended (or there is none), so a hand-off would be taken now (slice 13, Advanced › Files). */
export const designerFree = (next: AgentNext | undefined) => Boolean(next) && (!next!.run || TERMINAL.has(next!.run.status));
// NET-NEW (presentation only): how long the strip trusts the page's own record of a Go live click over a `/next` read that has not caught up.
const CLICK_HOLD_MS = 60_000;
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;

/** How often the one read is asked again: every 3 s while the designer works, a self-test runs or the server starts the agent; every
 * 15 s while a built version waits for its Go live click; otherwise not (a change the person makes elsewhere on the page asks again). */
export function nextInterval(next: AgentNext | undefined): number | false {
  if (!next) return false;
  const built = next.built;
  if ((next.run && !TERMINAL.has(next.run.status)) || (next.live && GOING.has(next.live.status))) return 3000;
  if (!built || built.clicked) return false;
  const test = built.test?.state ?? 'none';
  if (built.self_test || test === 'running' || test === 'none') return 3000;
  return built.can_go_live ? false : 15000;
}

/** The strip's facts from the one read, with what only this page knows: a 402 it was answered, the message it queued or could not
 * send, and the step and clock of the turn on screen. A read that fails leaves its part empty, as before. */
export function factsOf(next: AgentNext | undefined, page: { signedIn: boolean; outOfCredits: boolean; liveAgents?: boolean; queued: number; sendFailed: boolean;
  step: string | null; seconds: number | null; waiting: number; unhappy: number | null; conversations: number | null; teamChat?: string | null;
  /** Today's stop at the live agent's day limit, as its staff desk said it (the live inbox read). */
  dayLimit?: DayLimit | null;
  /** When the host answered the person's Go live click in this page (it answers before `/next` is read again). */
  deliveredAt?: number | null;
  /** The plan's live agents are all in use by the account's other agents (useLiveSlot). */
  slotFull?: boolean }): StripFacts {
  const run = next?.run ?? null;
  const terminal = run ? TERMINAL.has(run.status) : true;
  const working = Boolean(run && !terminal && !run.approval && run.status !== 'interrupted');
  // Proof round 2, bug 7c: the person's Go live click is recorded on the review card the moment its route answers; the strip says so then,
  // not only once its own read is asked again (it kept offering Go live for about 10 s).
  const clickedNow = Boolean(page.deliveredAt && Date.now() - page.deliveredAt < CLICK_HOLD_MS && next?.built && !next.built.clicked && (next.built.can_go_live || next.built.approvable));
  const built = next?.built ? (clickedNow ? { ...next.built, clicked: true, can_go_live: false } : next.built) : null;
  const test = built?.test;
  const passed = count(test?.passed), of = count(test?.of);
  const both = passed !== null && of !== null && of > 0 && passed <= of;
  const live = next?.live ? next.live : clickedNow ? { status: 'starting' } : null;
  const serving = live?.status === 'live';
  return {
    signedIn: page.signedIn,
    outOfCredits: page.outOfCredits,
    liveAgents: Boolean(page.outOfCredits && page.liveAgents),
    // `build` only for the build card (the host matches `brain.build_agent` by its exact name); any other approval is a request.
    approval: run?.approval ? (run.build_card ? 'build' : 'other') : null,
    question: Boolean(run?.question),
    key: next?.key ?? null,
    pages: next?.pages ? { ticked: next.pages.ticked, total: next.pages.total } : null,
    working: working ? { step: page.step, seconds: page.seconds } : null,
    queued: page.queued,
    sendFailed: page.sendFailed,
    trouble: run && !page.sendFailed ? TROUBLE[run.status] ?? null : null,
    limit: run?.status === 'limit_reached' ? run.limit ?? null : null,
    built: built ? { version: built.version ?? null, approved: Boolean(built.approved), approvable: Boolean(built.approvable),
      canGoLive: Boolean(built.can_go_live), clicked: Boolean(built.clicked),
      test: { state: test?.state ?? 'none', passed: both ? passed : null,
        of: both || (test?.state === 'not_run' && of !== null && of > 0) ? of : null,
        done: built.self_test?.done ?? null, total: built.self_test?.total ?? null, failed: both ? count(test?.failed) : null,
        ungraded: test?.ungraded ?? null, stop: test?.stop_reason ?? null },
      improving: Boolean(built.improving) } : null,
    live: live ? { status: live.status, current: Boolean(live.current), version: live.version ?? null, canStart: Boolean(live.can_start),
      stillServing: live.still_serving ?? null } : null,
    liveOff: Boolean(next?.live_off),
    // no designer run at all and nothing built: the read is in, and no turn has happened yet
    noTurn: next !== undefined && run === null && built === null,
    waiting: serving ? page.waiting : 0,
    dayLimit: serving && page.dayLimit ? { amount: page.dayLimit.display, at: page.dayLimit.stopped_at.slice(11, 16) } : null,
    unhappy: serving ? page.unhappy : null,
    conversations: serving ? page.conversations : null,
    read: next?.read ?? null,
    // where the person talks to the live agent (the host decides it from the live view: the team chat, or the public page once on)
    talk: serving ? live?.talk ?? null : null,
    chatUrl: serving ? live?.chat_url ?? null : null,
    teamRestart: serving && page.teamChat === 'restart_needed',
    slotFull: !serving && Boolean(page.slotFull),
  };
}

/** The one read of where the agent stands, shared (one key, one interval) by the strip and every card that needs the designer's state. */
export function useAgentNext(workspaceId: string) {
  const revision = useApiAuthRevision();
  const { search } = useLocation();
  const runOnScreen = new URLSearchParams(search).get('brain_run') ?? '';
  return useQuery<AgentNext>({ queryKey: ['agent-next', revision, workspaceId, runOnScreen], retry: false,
    queryFn: ({ signal }) => readNext(workspaceId, signal), refetchInterval: current => nextInterval(current.state.data),
    placeholderData: keptForAgent<AgentNext>(workspaceId) });
}

/** Whether the designer is working now (its run is on, not waiting for an approval); `null` until the host has said. The same rule the
 * strip's `working` fact uses. */
export function useDesignerWorking(workspaceId: string): boolean | null {
  const next = useAgentNext(workspaceId).data;
  if (!next) return null;
  const run = next.run ?? null;
  return Boolean(run && !TERMINAL.has(run.status) && !run.approval && run.status !== 'interrupted');
}

/** Every fact the strip and the dock need, from one read of where the agent stands (`GET …/next`), the live agent's own numbers
 * and the turn facts Studio publishes. The cards on the page change the records by the person's clicks: when one of their reads (the
 * review card, the live view, the page choice, the conversation) gets new data, the strip asks again at once. */
export function useStripFacts(workspaceId: string, { follow = false }: { follow?: boolean } = {}): StripFacts {
  const revision = useApiAuthRevision();
  const next = useAgentNext(workspaceId);
  const client = useQueryClient();
  const [changed, setChanged] = useState(0);
  useEffect(() => {
    // Only the reads the person's clicks change, by their own keys (the cards' reads, never this strip's own).
    const watched = new Set(['designer-review', 'golive', 'designer-page-choice', 'designer-history', 'designer-knowledge']);
    return client.getQueryCache().subscribe(event => {
      const key = event.query.queryKey;
      if (event.type === 'updated' && event.action.type === 'success' && watched.has(String(key[0])) && key.includes(workspaceId)) setChanged(value => value + 1);
    });
  }, [client, workspaceId]);
  const refetch = next.refetch;
  useEffect(() => { if (changed > 0) void refetch(); }, [changed, refetch]);
  // A turn that ends may have opened a key card or changed what waits: the review card the cards read (which polls only once something
  // is built) is read again then, so the cards and the dock show a key card the turn opened without a reload (proof round 1, bug 3).
  // One reader does it; `/next` itself follows the run every 3 s while it works.
  const turnRun = next.data?.run ?? null;
  const turnOver = turnRun ? TERMINAL.has(turnRun.status) : true;
  const ended = useRef({ runId: '', live: false });
  useEffect(() => {
    if (!follow || !turnRun) return;
    const seen = ended.current;
    if (seen.runId === turnRun.run_id && seen.live && turnOver) void client.invalidateQueries({ queryKey: ['designer-review', revision, workspaceId] });
    ended.current = { runId: turnRun.run_id, live: !turnOver };
  }, [follow, turnRun?.run_id, turnOver, client, revision, workspaceId]);
  const serving = next.data?.live?.status === 'live';
  // Whether this account can pay for a new run, from the host's own gate (GET /api/account/payment); a 402 seen in this page reads it
  // again at once
  const payment = usePaymentState();
  const [noCredits, setNoCredits] = useState(false);
  // a host that does not answer the read (an older one) leaves the line to the 402s this page sees, as before
  const outNow = typeof payment.data?.can_pay === 'boolean' ? outOfCredits(payment.data) : noCredits;
  // While the agent is stopped at its day limit the live Inbox is read again every 30 s, so the line clears once it answers again
  // (a build with a higher limit put live, or 00:00 UTC)
  const inbox = useQuery({ queryKey: ['live-inbox', revision], enabled: serving || outNow, retry: false, queryFn: ({ signal }) => liveInboxClient.read(signal),
    refetchInterval: query => query.state.data?.agents.some(agent => agent.workspace_id === workspaceId && agent.day_limit) ? DAY_LIMIT_READ_MS : false });
  // The same read (and cache entry) as User Chats' own numbers for this week (ConversationsStrip): when that tab reads a new conversation,
  // this line counts it too, without a reload (QA walk 2026-12-14: the header said 0 while User Chats listed 1).
  const numbers = useQuery({ queryKey: ['numbers', revision, workspaceId, 'this_week'], enabled: serving, retry: false,
    queryFn: ({ signal }) => readNumbers(workspaceId, 'this_week', signal) });
  const turn = useTurnFacts(workspaceId);
  // Proof round 2, bug 4: whether a live team agent's team chat needs one restart is the live view's fact (the strip says it, the card does it)
  const live = useLiveView(workspaceId, serving);
  // the plan's live agents, from the billing status and the Agents list Studio already reads: the strip warns before a Go live it would refuse
  const slot = useLiveSlot(workspaceId);
  useEffect(() => {
    // Only the out-of-credits code says so: a plan limit or a paused agent has its own words in the dialog, and "Add credits" would mislead.
    const seen = (event: Event) => {
      if ((event as CustomEvent<PaymentNeeded>).detail?.code !== 'insufficient_credits') return;
      setNoCredits(true);
      void payment.refetch();
    };
    window.addEventListener(paymentNeededEvent, seen);
    return () => window.removeEventListener(paymentNeededEvent, seen);
  }, [payment.refetch]);
  const runId = next.data?.run?.run_id ?? null;
  const since = runId !== null && turn.runId === runId ? turn.startedAt : null;
  const week = numbers.data?.numbers;
  // Re-score 2026-12-02, item 2: the host's own count of unhappy conversations, the one Conversations, the weekly card and Home show
  const unhappy = week ? week.unhappy ?? null : null;
  return factsOf(next.data, {
    // Only a real refusal says "sign in" (the host refusing the read): a first visit with no token whose reads the host still serves is
    // not signed out for the strip (release gate 2026-10-29: the host is the authority).
    signedIn: !isAuthFailure(next.error),
    outOfCredits: outNow,
    // the second sentence (its live agents stopped answering) only when the account has a live agent: this one, or another in the live Inbox
    liveAgents: serving || (inbox.data?.agents.length ?? 0) > 0,
    queued: turn.queued,
    sendFailed: turn.sendFailed,
    step: runId !== null && turn.runId === runId ? turn.step : null,
    seconds: since !== null ? Math.max(0, (Date.now() - since) / 1000) : null,
    waiting: inbox.data?.agents.find(agent => agent.workspace_id === workspaceId)?.approvals?.length ?? 0,
    dayLimit: inbox.data?.agents.find(agent => agent.workspace_id === workspaceId)?.day_limit ?? null,
    unhappy,
    conversations: week ? week.conversations : null,
    teamChat: live.data?.team_chat ?? null,
    deliveredAt: turn.deliveredAt,
    slotFull: slot.full,
  });
}

/** Whether the card `target` is on screen, followed as the page changes (a sheet tab opens, the sheet folds). */
function useCardShown(target: Target | null): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!target) { setShown(false); return; }
    let frame = 0;
    const check = () => { frame = 0; setShown(cardShown(target)); };
    check();
    const observer = new MutationObserver(() => { if (!frame) frame = requestAnimationFrame(check); });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'class', 'data-state'] });
    window.addEventListener('resize', check);
    return () => { observer.disconnect(); window.removeEventListener('resize', check); if (frame) cancelAnimationFrame(frame); };
  }, [target]);
  return shown;
}

/** The one line under the agent's name: what is happening, what exists, and the one thing the person can do now (plan section 2.2). It
 * shows the true state; it is not a pipeline and asks nothing of the designer. Every action navigates: a jump to the card that decides, a
 * link, or words put in the message box for the person to send. Nothing here posts. */
/** `goLiveInHeader`: the page's header holds the one go-live control (GoLiveMenu), so the strip says the state only and offers no second
 * way to that click. */
export function StatusStrip({ workspaceId, onFill, goLiveInHeader = false }: { workspaceId: string; onFill: (text: string) => void; goLiveInHeader?: boolean }) {
  const t = useText();
  const { language } = useLanguage();
  const facts = useStripFacts(workspaceId, { follow: true });
  const read = useAgentNext(workspaceId).data !== undefined;
  const step = goLiveInHeader ? besideHeader(nextStep(facts)) : nextStep(facts);
  // The card that decides is already on screen: its button is the page's one primary, and the strip's jump steps back to a pointer.
  const cardOnScreen = useCardShown(step.action?.kind === 'jump' ? step.action.target : null);
  const navigate = useNavigate();
  const location = useLocation();
  const say = (words: Words) => t(words.key as MessageKey, words.vars);
  // The clock of a working turn ticks once a second (the brain's own activity, the one thing that moves by itself here).
  const [, tick] = useState(0);
  useEffect(() => {
    if (step.row !== 6 || facts.working?.seconds == null) return;
    const timer = window.setInterval(() => tick(value => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [step.row, facts.working?.seconds == null]);
  // A jump from another tab first opens the conversation, then finds the card once it is drawn (at most 3 s).
  const pending = useRef<Target | null>(null);
  useEffect(() => {
    const target = pending.current;
    if (!target) return;
    let tries = 0;
    const timer = window.setInterval(() => { if (jumpToCard(target) || ++tries > 30) { pending.current = null; window.clearInterval(timer); } }, 100);
    return () => window.clearInterval(timer);
  }, [location.pathname]);
  // Before the first read of this agent answers, nothing is known of it: an empty strip, never "Draft · nothing is built yet" of an
  // agent whose version is built (a page opened or reloaded while its self-test ran showed that for a moment)
  if (!read && facts.signedIn && !facts.outOfCredits) return <div className="status-strip" role="region" aria-label="Where things stand" aria-busy="true" />;
  const root = `/workspaces/${encodeURIComponent(workspaceId)}/agent/`;
  function jump(target: Target) {
    if (jumpToCard(target)) return;
    pending.current = target;
    if (!location.pathname.endsWith('/design')) navigate({ pathname: `${root}design`, search: location.search });
  }
  const action = step.action;
  const label = action ? say(action.label) : '';
  const clock = step.row === 6 && facts.working?.seconds != null ? elapsed(facts.working.seconds, language) : null;
  const dock = openCards(facts);
  return <div className="status-strip" role="region" aria-label="Where things stand" data-tone={step.tone} data-row={step.row}>
    <Badge tone={step.state === 'live' ? 'success' : step.state === 'going-live' ? 'ai' : 'neutral'} mark={step.state === 'live'}>{t(`strip.state.${step.state}` as MessageKey)}</Badge>
    {/* polite, not a status role: one live line on every tab must not stand in for a page's own status */}
    <p className="status-strip-line" aria-live="polite" aria-atomic="true">
      {step.tone === 'working' && <span className="status-strip-avatar" aria-hidden="true"><AgentAvatar size={20} label="" state="thinking" /></span>}
      {step.tone === 'trouble' && <CircleAlert className="status-strip-alert" aria-hidden="true" strokeWidth={1.75} />}
      {step.happening && <span className="status-strip-happening">{say(step.happening)}{clock && <span className="nums"> · {clock}</span>}</span>}
      {step.exists.map((fact, index) => <span key={index} className={KEEP_ON_PHONE.has(fact.key) ? 'status-strip-fact status-strip-fact--keep' : 'status-strip-fact'}>
        {(step.happening || index > 0) && <><span aria-hidden="true">·</span> </>}{say(fact)}</span>)}
    </p>
    {action && (action.kind === 'link' && action.to === 'public-chat' && facts.chatUrl
      // the public chat page is the agent's own page, opened beside Studio
      ? <a className={`ui-button ${step.tone === 'you' ? 'ui-button--primary' : 'ui-button--secondary'} status-strip-action`}
        href={facts.chatUrl} target="_blank" rel="noopener noreferrer">{label}<ExternalLink aria-hidden="true" strokeWidth={1.75} className="status-strip-arrow" /></a>
      : action.kind === 'link'
      ? <Link className={`ui-button ${step.tone === 'you' ? 'ui-button--primary' : 'ui-button--secondary'} status-strip-action`}
        to={action.to === 'signin' ? '/' : action.to === 'billing' ? '/settings/billing' : action.to === 'inbox' ? '/inbox'
          : action.to === 'team-chat' ? teamChatPath(workspaceId) : action.to === 'public-link' ? `${root}use#public-link`
          : `${root}conversations?outcome=unhappy`}>
        {label}<ArrowRight aria-hidden="true" strokeWidth={1.75} className="status-strip-arrow" /></Link>
      // A jump is navigation, so it is a link to the card (it never shares a button's name with the card that decides).
      : action.kind === 'jump' ? <a href={`#card-${action.target}`} className={`ui-button ${step.tone === 'trouble' || cardOnScreen ? 'ui-button--secondary' : 'ui-button--primary'} status-strip-action`}
        onClick={event => { event.preventDefault(); jump(action.target); }}>{label}<ArrowRight aria-hidden="true" strokeWidth={1.75} className="status-strip-arrow" /></a>
      : <Button className="status-strip-action" variant="secondary" onClick={() => onFill(say(action.text))}>{label}</Button>)}
    {dock.length > 1 && <p className="status-strip-more">{t('strip.alsoWaiting', { n: dock.length - 1 })}</p>}
  </div>;
}
