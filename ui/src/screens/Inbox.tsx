import { ChevronLeft, Inbox as InboxIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { inboxClient } from '../api/inboxClient';
import { useSpendToday } from '../api/overviewClient';
import { SpendBanner } from '../components/SpendTodayBanner';
import { liveInboxClient, type LiveDecisionResult } from '../api/liveInboxClient';
import type { DeskApproval, InboxApproval, InboxComments, InboxQuestion, InboxWeeklyAlert, PendingApprovalView } from '../api/generated';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useReadsAllowed } from '../hooks/useAuth';
import { approvalRemainingLabel, KernelApprovalCard } from '../components/KernelApprovalCard';
import { approvalPresentation } from '../components/approvalPresentation';
import { approvalSummary } from '../components/approvalWords';
import { LiveApprovalDetail } from '../components/LiveDeskDetail';
import { LiveRulesDetail } from '../components/LiveRules';
import { QuestionRun } from '../components/QuestionRun';
import { isAuthFailure, SignInNeeded } from '../components/SignInNeeded';
import { Badge, Button, EmptyState, ErrorState, Loader } from '../components/ui/primitives';
import { useLanguage, useText } from '../i18n';
import '../chat/bidi.css';
import './Inbox.css';

/** `badge`: the shell's count and link, which ask nothing while a signed-out person looks at the page (the Inbox page reads for itself). */
function useInbox(checks = false, badge = false) {
  const revision = useApiAuthRevision();
  const { allowed } = useReadsAllowed();
  return useQuery({ queryKey: ['native-inbox', revision, checks], enabled: !badge || allowed, queryFn: ({ signal }) => inboxClient.read(signal, checks),
    refetchInterval: query => (isAuthFailure(query.state.error) ? false : 5000) });
}

/** RF-53: the cards the client's live agents wait on, read through the deployer; only the Inbox page asks (each read asks
 * every live agent, so the shell badge does not poll it). */
function useLiveInbox() {
  const revision = useApiAuthRevision();
  return useQuery({ queryKey: ['live-inbox', revision], queryFn: ({ signal }) => liveInboxClient.read(signal),
    refetchInterval: 15000, retry: false });
}

/** The number of approvals and questions waiting: the same read (and query key) the top bar's link uses, so Home asks nothing more. */
export function useInboxCount(): number | null {
  const inbox = useInbox(false, true);
  return !inbox.isError && inbox.data !== undefined ? inbox.data.count : null;
}

/** `short`: the phone bar's one-word label, where a long name (Persian) would be cut. */
export function InboxLink({ short = false }: { short?: boolean }) {
  const inbox = useInbox(false, true);
  const { signedOut } = useReadsAllowed();
  const { pathname } = useLocation();
  const t = useText();
  const available = !inbox.isError && inbox.data !== undefined;
  // The link's name is its visible word plus the state, so it is translated with the visible word (the only
  // accessible name that is: the other landmark names stay as the tests and the end-to-end tester know them).
  const label = signedOut ? t('inbox.link.signIn') : inbox.isError ? (isAuthFailure(inbox.error) ? t('inbox.link.signIn') : t('inbox.link.unavailable')) : available ? t('inbox.link.count', { count: inbox.data.count }) : t('inbox.link.checking');
  return <Link className="shell-link" to="/inbox" aria-current={pathname === '/inbox' ? 'page' : undefined} aria-label={label} title={label}>
    <InboxIcon aria-hidden="true" /><span className="shell-link-label">{t(short ? 'shell.nav.inboxShort' : 'shell.nav.inbox')}</span>{available && inbox.data.count > 0 && <> <Badge tone="brand">{t('ui.number', { n: inbox.data.count })}</Badge></>}
  </Link>;
}

/** D7: a build approval's description is the build's JSON (ids, hashes, the model). The Inbox never shows it: a build is "Build
 * your agent" and, when the card has one, its purpose line (the client's own words); an action whose description is JSON
 * gets the plain heading for its tool; any other description is shown as the host or the agent wrote it. */
const isJson = (text: string) => { try { return typeof JSON.parse(text) === 'object'; } catch { return false; } };
/** Strip raw JSON descriptions on non-build approvals so neither the row nor the inline detail card renders raw JSON. */
function plainApproval(approval: PendingApprovalView): PendingApprovalView {
  return !approvalPresentation(approval).build && approval.description && isJson(approval.description)
    ? { ...approval, description: '' }
    : approval;
}

/** The one-line title of an approval for the list. */
function approvalTitle(approval: PendingApprovalView, t: ReturnType<typeof useText>, language: string): string {
  if (approvalPresentation(approval).build) return t('buildcard.title');
  return approvalSummary(plainApproval(approval), t, language);
}

const SHOWN_FAILURES = 5;
const qualityLink = (workspaceId: string) => `/workspaces/${encodeURIComponent(workspaceId)}/agent/quality`;

/** 04.99: what the agent's weekly check still fails, in plain words; the Quality tab holds the detail. */
function WeeklyBody({ row }: { row: InboxWeeklyAlert }) {
  const t = useText();
  const names = row.failed_questions;
  return <>
    <p>{names.length === 1 ? t('inbox.weeklyOne') : t('inbox.weeklyMany', { n: names.length })}</p>
    <ul>{names.slice(0, SHOWN_FAILURES).map((name, index) => <li key={index} className="bidi-auto" dir="auto">{name}</li>)}</ul>
    {names.length > SHOWN_FAILURES && <p className="ui-secondary">{t('inbox.more', { n: names.length - SHOWN_FAILURES })}</p>}
    <Link to={qualityLink(row.workspace_id)}>{t('inbox.quality')}</Link>
  </>;
}

/** 05.55: the review set's size per agent; reviewing happens on the agent's Quality tab. */
function CommentsBody({ row }: { row: InboxComments }) {
  const t = useText();
  return <>
    <p>{row.comments_to_review === 1 ? t('inbox.commentsOne') : t('inbox.commentsMany', { n: row.comments_to_review })}</p>
    <Link to={qualityLink(row.workspace_id)}>{t('inbox.reviewComments')}</Link>
  </>;
}

function runLink(runId: string) { return `/agents/conversation?run=${encodeURIComponent(runId)}`; }

/** Inbox links identify saved runs, including ordinary questions without an
 * agent binding. The existing view reads the authenticated canonical result
 * and question context; the URL never supplies admission authority. */
export function InboxConversation() {
  const [search] = useSearchParams();
  const t = useText();
  const runId = search.get('run');
  return runId ? <QuestionRun key={runId} initialRunId={runId} />
    : <ErrorState title={t('inbox.turn.unavailable')} description={t('inbox.turn.text')} />;
}

/** One thing in the desk. The list, the counts and the detail all read this one shape; nothing here is new data. */
type Item = { key: string; kind: 'approval' | 'question' | 'weekly' | 'comments' | 'live' | 'rules'; agent: string; agentKey: string; title: string;
  badge: string; tone: 'brand' | 'neutral'; age: string;
  approval?: InboxApproval; question?: InboxQuestion; weekly?: InboxWeeklyAlert; comments?: InboxComments;
  live?: { workspaceId: string; approval: DeskApproval; missed?: boolean }; rules?: { workspaceId: string } };
type View = 'needs' | 'weekly' | 'live' | `agent:${string}`;

const NOTICE_MS = 8000;     // the manager's decision on RF-53: about 8 seconds, or until the person's next action in the tab

/** The line above the list that says what a live card's decision came to, naming the agent and the action. */
function liveNotice(result: LiveDecisionResult, agent: string, action: string, handoff: boolean, t: ReturnType<typeof useText>) {
  if (result.kind === 'decided') {
    const key = result.status === 'denied' ? (handoff ? 'inbox.live.notice.closed' : 'inbox.live.notice.rejected')
      : (handoff ? 'inbox.live.notice.taken' : 'inbox.live.notice.approved');
    return { text: t(key, { agent, action }), tone: 'done' as const };
  }
  return { text: t(result.kind === 'gone' ? 'inbox.live.notice.gone' : 'inbox.live.notice.conflict', { agent, action }),
    tone: 'conflict' as const };
}

/** 05.28 / . Ported with changes from openclaw@c074824a27c96d3983043f9eeb33823cd1772d8c
 * ui/src/components/sidebar-attention-entries.ts:buildSidebarInboxEntries:
 * approvals first; one canonical projection supplies both page and shell count.
 * Brain-first brief 2026-10-23, design D: the same items as a desk (views, list, detail); no behaviour changed.
 */
export function Inbox() {
  const inbox = useInbox(true);
  const liveInbox = useLiveInbox();
  const t = useText();
  // Hold an immutable review snapshot per approval_id in the 3rd detail column so background refetches never replace its revision
  // mid-decision or clear an acknowledged DecisionLine until the person selects another request.
  const [snapshots, setSnapshots] = useState<Record<string, InboxApproval>>({});
  const [pinnedItem, setPinnedItem] = useState<Item | null>(null);
  const { language } = useLanguage();
  const [now, setNow] = useState(Date.now);
  const [chosenView, setChosenView] = useState<View | null>(null);
  const [agentFilter, setAgentFilter] = useState<string>('all');
  const [legacyDismissed, setLegacyDismissed] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  // The result of a live card's decision (the manager's decision on RF-53, recorded with ): the decided card leaves the list
  // at the next read, so the confirmation lives above the list, not in the card. It stays until the person's next action here or
  // NOTICE_MS, whichever comes first; the list reloads underneath it.
  const [notice, setNotice] = useState<{ text: string; tone: 'done' | 'conflict' } | null>(null);
  useEffect(() => {
    if (notice === null) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const refresh = async (forKey?: string, forId?: string) => {
    if (forKey) setPicked(prev => prev ?? forKey);
    const result = await inbox.refetch();
    if (!forId) return;
    const fresh = result.data?.approvals.find(row => row.approval.approval_id === forId);
    if (fresh) {
      setSnapshots(prev => {
        const held = prev[forId];
        return held && fresh.approval.revision > held.approval.revision ? { ...prev, [forId]: fresh } : prev;
      });
    }
  };
  const data = inbox.data;
  const liveData = liveInbox.data;
  const spendToday = useSpendToday();
  const items = useMemo<Item[]>(() => {
    if (!data) return [];
    const list: Item[] = [];
    for (const agent of liveData?.agents ?? []) {
      for (const approval of agent.approvals ?? []) {
        list.push({ key: `l:${agent.workspace_id}:${approval.approval_id}`, kind: 'live', agent: agent.agent_name, agentKey: agent.workspace_id,
          title: approval.kind === 'handoff' && typeof approval.args.summary === 'string' ? approval.args.summary : approval.description || approval.tool,
          badge: t(approval.kind === 'handoff' ? 'inbox.live.handoffBadge' : 'inbox.live.badge'), tone: 'brand',
          age: approvalRemainingLabel(Date.parse(approval.expires_at), now, t, language), live: { workspaceId: agent.workspace_id, approval } });
      }
      // a hand-off nobody took in time stays listed, with the way to reach the visitor, until it is a week old
      for (const approval of agent.missed ?? []) {
        list.push({ key: `m:${agent.workspace_id}:${approval.approval_id}`, kind: 'live', agent: agent.agent_name, agentKey: agent.workspace_id,
          title: typeof approval.args.summary === 'string' ? approval.args.summary : t('inbox.live.handoffBadge'),
          badge: t('inbox.live.missedBadge'), tone: 'neutral', age: '', live: { workspaceId: agent.workspace_id, approval, missed: true } });
      }
    }
    for (const row of data.approvals) {
      list.push({ key: `a:${row.approval.approval_id}`, kind: 'approval', agent: row.agent_name, agentKey: row.workspace_id ?? row.agent_name,
        title: approvalTitle(row.approval, t, language), badge: t('inbox.approvalBadge'), tone: 'brand',
        age: approvalRemainingLabel(Date.parse(row.approval.expires_at), now, t, language), approval: row });
    }
    for (const row of data.questions) {
      list.push({ key: `q:${row.context.run_id}`, kind: 'question', agent: row.agent_name, agentKey: row.workspace_id ?? row.agent_name,
        title: row.context.output.questions[0]?.question ?? t('inbox.questionBadge'), badge: t('inbox.questionBadge'), tone: 'brand', age: '', question: row });
    }
    for (const row of data.weekly_alerts ?? []) {
      const n = row.failed_questions.length;
      list.push({ key: `w:${row.workspace_id}`, kind: 'weekly', agent: row.agent_name, agentKey: row.workspace_id,
        title: n === 1 ? t('inbox.weeklyRowOne') : t('inbox.weeklyRowMany', { n }), badge: t('inbox.weeklyBadge'), tone: 'brand', age: '', weekly: row });
    }
    for (const row of data.comments_to_review ?? []) {
      const n = row.comments_to_review;
      list.push({ key: `c:${row.workspace_id}`, kind: 'comments', agent: row.agent_name, agentKey: row.workspace_id,
        title: n === 1 ? t('inbox.commentsOne') : t('inbox.commentsMany', { n }), badge: t('inbox.comments'), tone: 'neutral', age: '', comments: row });
    }
    return list;
  }, [data, liveData, now, t, language]);
  // a hand-off nobody took is listed under Live agents for the team to follow up; it is no decision that waits on them
  const needs = items.filter(item => item.kind === 'approval' || item.kind === 'question' || (item.kind === 'live' && !item.live?.missed));
  const live = items.filter(item => item.kind === 'live');
  const waitingLive = live.filter(item => !item.live?.missed);
  const unreachable = (liveData?.agents ?? []).filter(agent => agent.state.state !== 'ok');
  const leftOut = liveData?.left_out ?? 0;   // live agents past the reply's cap; the ones that need a person come first
  // each reachable live agent's approval rules, in the "Live agents" view only (they are no request waiting).
  const ruleItems: Item[] = (liveData?.agents ?? []).filter(agent => agent.state.state === 'ok').map(agent => ({
    key: `r:${agent.workspace_id}`, kind: 'rules', agent: agent.agent_name, agentKey: agent.workspace_id, title: t('inbox.rules.title'),
    badge: t('inbox.rules.badge'), tone: 'neutral', age: '', rules: { workspaceId: agent.workspace_id } }));
  const weekly = items.filter(item => item.kind === 'weekly' || item.kind === 'comments');
  const agents = useMemo(() => {
    const byKey = new Map<string, { key: string; name: string; count: number }>();
    for (const item of items) {
      const found = byKey.get(item.agentKey);
      if (found) found.count++; else byKey.set(item.agentKey, { key: item.agentKey, name: item.agent, count: 1 });
    }
    return [...byKey.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [items]);
  // Until the person picks a view: the decisions waiting, or, when there are none, the weekly checks.
  const view: View = chosenView ?? (needs.length === 0 && weekly.length > 0 ? 'weekly' : 'needs');
  const baseShown = agentFilter !== 'all'
    ? items.filter(item => item.agentKey === agentFilter)
    : view === 'needs' ? needs : view === 'weekly' ? weekly : view === 'live' ? [...live, ...ruleItems] : items.filter(item => `agent:${item.agentKey}` === view);
  const shown = baseShown;
  // A request that was answered (or expired) stays pinned in the 3rd detail column until the person picks another row,
  // so its confirmation receipt + Open run link (or 409 conflict alert) never jump away under the cursor.
  const chosen = shown.find(item => item.key === picked) ?? null;
  const pinned = !chosen && picked && pinnedItem?.key === picked ? pinnedItem : null;
  const selected = chosen ?? pinned ?? shown[0] ?? null;
  const selectedApprovalId = selected?.approval?.approval.approval_id;
  useEffect(() => {
    if (!selected?.approval || !selectedApprovalId) return;
    const row = selected.approval;
    setSnapshots(prev => (prev[selectedApprovalId] ? prev : { ...prev, [selectedApprovalId]: row }));
    setPinnedItem(prev => (prev?.key === selected.key ? prev : selected));
  }, [selected, selectedApprovalId]);
  const inlineApproval = selectedApprovalId ? (snapshots[selectedApprovalId] ?? selected?.approval ?? null) : null;
  const pick = (next: View) => { setChosenView(next); setAgentFilter('all'); setPicked(null); setPinnedItem(null); setNotice(null); };
  const open = (key: string) => { setPicked(key); setNotice(null); };
  // On a phone the picked request replaces the list: focus follows it (to Back), and Back returns focus to the row it came from.
  const back = useRef<HTMLButtonElement>(null);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const lastPicked = useRef<string | null>(null);
  const chosenKey = chosen?.key ?? null;
  useEffect(() => {
    const phone = typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 899.98px)').matches;
    if (!phone) { lastPicked.current = chosenKey; return; }
    if (chosenKey !== null) back.current?.focus();
    else if (lastPicked.current !== null) rows.current.get(lastPicked.current)?.focus();
    lastPicked.current = chosenKey;
  }, [chosenKey]);
  const viewButton = (id: View, label: string, count: number | null, key = id as string) => <li key={key}>
    <button type="button" className="inbox-view" aria-pressed={view === id} onClick={() => pick(id)}>
      <span className="inbox-view-label bidi-auto" dir="auto">{label}</span>{count !== null && <span className="inbox-view-count">{t('ui.number', { n: count })}</span>}
    </button></li>;
  return <section className="shell-inbox-page inbox-desk" aria-label="Your inbox" data-detail={chosen ? 'open' : undefined}>
    <header className="inbox-head">
      <div><h1>{t('inbox.title')}</h1><p className="ui-secondary">{t('inbox.intro')}</p></div>
      {data && !inbox.isError && agents.length > 0 && (
        <select
          className="inbox-agent-select"
          aria-label={t('inbox.filter.label')}
          value={agentFilter}
          onChange={event => { setAgentFilter(event.target.value); setPicked(null); setPinnedItem(null); setNotice(null); }}
        >
          <option value="all">{t('inbox.filter.allAgents')}</option>
          {agents.map(agent => (
            <option key={agent.key} value={agent.key}>{agent.name} ({t('ui.number', { n: agent.count })})</option>
          ))}
        </select>
      )}
    </header>
    {inbox.isLoading && <Loader label="Getting your inbox" />}
    {inbox.isError && (isAuthFailure(inbox.error) ? <SignInNeeded title={t('inbox.unavailable')} signedOut={t('inbox.signedOut')} icon={InboxIcon} withSignIn />
      : <ErrorState title={t('inbox.unavailable')} description={t('inbox.unavailable.text')}>
        <Button onClick={() => void refresh()}>{t('inbox.retry')}</Button></ErrorState>)}
    {data && !inbox.isError && <>
      {(view === 'live' || view === 'needs') && !legacyDismissed && unreachable.length > 0 && (
        <div className="inbox-legacy-banner" role="status">
          <span className="bidi-auto" dir="auto">
            {unreachable.length === 1
              ? t('inbox.live.agentUnavailable', { agent: unreachable[0].agent_name, reason: unreachable[0].state.message ?? t('inbox.live.unreachable') })
              : t('inbox.legacySummary', { n: unreachable.length })}
          </span>
          <Button variant="quiet" onClick={() => setLegacyDismissed(true)}>{t('ui.dismiss')}</Button>
        </div>
      )}
      {/* The platform's daily limit, for the operator only (the query asks nothing of anyone else): a state of the day, shown while it holds */}
      {spendToday.data && <SpendBanner today={spendToday.data} />}
      {(liveData?.agents ?? []).filter(agent => agent.day_limit).map(agent => (
        // A live agent stopped at its day spending limit today (its own records, hosts/day_limit.py): one notice for the day
        <div key={`d:${agent.workspace_id}`} className="inbox-legacy-banner inbox-day-limit" role="status">
          <span dir={language === 'fa' ? 'rtl' : 'ltr'}>{t('inbox.live.dayLimit', { agent: agent.agent_name, amount: agent.day_limit!.display,
            at: agent.day_limit!.stopped_at.slice(11, 16) })}</span>
          <Link to={`/workspaces/${encodeURIComponent(agent.workspace_id)}/agent/`}>{t('inbox.live.dayLimitOpen')}</Link>
        </div>
      ))}
      <nav className="inbox-views" aria-label={t('inbox.views')}>
        <ul>
          {viewButton('needs', t('inbox.view.needs'), needs.length)}
          {viewButton('weekly', t('inbox.weekly'), weekly.length)}
          {liveData?.staff !== false && viewButton('live', t('inbox.live.view'), live.length)}
        </ul>
      </nav>
      <div className="inbox-cols">
        <div className="inbox-listcol">
          <p className="inbox-col-header">{t('inbox.col.queue', { n: shown.length })}</p>
          <p role="status" aria-live="polite" className="inbox-live-notice bidi-auto" dir="auto" data-tone={notice?.tone}>{notice?.text}</p>
          {view === 'live' && liveInbox.isError && <p className="inbox-none ui-secondary">{t('inbox.live.unreachable')}</p>}
          {(view === 'live' || view === 'needs') && leftOut > 0 && <p className="inbox-none ui-secondary" data-testid="inbox-live-left-out">
            {leftOut === 1 ? t('inbox.live.leftOutOne') : t('inbox.live.leftOutMany', { n: leftOut })}</p>}
          {shown.length === 0
            ? (view === 'needs' && agentFilter === 'all' && data.count === 0 && waitingLive.length === 0 ? <EmptyState title={t('inbox.empty')} description={t('inbox.empty.text')}>
              {/* the one calm way on: the agents, where the requests come from */}
              <Link className="ui-button ui-button--secondary" to="/agents">{t('inbox.empty.agents')}</Link></EmptyState>
              : <p className="inbox-none ui-secondary">{t('inbox.viewEmpty')}</p>)
            : <ul className="inbox-list" aria-label={t('inbox.list')}>
              {shown.map(item => <li key={item.key}>
                <button type="button" className="inbox-row" ref={node => { if (node) rows.current.set(item.key, node); else rows.current.delete(item.key); }} aria-current={selected?.key === item.key ? 'true' : undefined} onClick={() => open(item.key)}>
                  <span className="inbox-tile" aria-hidden="true">{Array.from(item.agent)[0]?.toLocaleUpperCase()}</span>
                  <span className="inbox-row-body">
                    <span className="inbox-row-meta"><span className="inbox-row-agent bidi-auto" dir="auto">{item.agent}</span>
                      {item.age && <span className="inbox-row-age">{item.age}</span>}</span>
                    <span className="inbox-row-title bidi-auto" dir="auto">{item.title}</span>
                    <span className="inbox-row-kind" data-kind={item.kind}>{item.badge}</span>
                  </span>
                </button></li>)}
            </ul>}
        </div>
        <section className="inbox-detail" aria-label={t('inbox.detail')}>
          <p className="inbox-col-header">{t('inbox.col.detail')}</p>
          {selected ? <>
            <Button ref={back} variant="quiet" className="inbox-back" onClick={() => setPicked(null)}><ChevronLeft className="inbox-back-chevron" aria-hidden="true" strokeWidth={1.75} />{t('inbox.back')}</Button>
            <div className="inbox-detail-head"><span className="inbox-tile" aria-hidden="true">{Array.from(selected.agent)[0]?.toLocaleUpperCase()}</span>
              <h2 className="bidi-auto" dir="auto">{selected.agent}</h2><Badge tone={selected.tone}>{selected.badge}</Badge></div>
            <div className="inbox-detail-body">
              {selected.approval && inlineApproval && <>
                <KernelApprovalCard key={inlineApproval.approval.approval_id} approval={plainApproval(inlineApproval.approval)}
                  onRefresh={() => refresh(selected.key, inlineApproval.approval.approval_id)} />
                <div className="ui-actions"><Link to={runLink(inlineApproval.approval.run_id)}>{t('inbox.openRun')}</Link></div>
              </>}
              {selected.question && <>
                {selected.question.context.output.questions.map((question, index) => <p key={index} className="bidi-auto" dir="auto">{question.question}</p>)}
                <Link to={runLink(selected.question.context.run_id)}>{t('inbox.answer')}</Link>
              </>}
              {selected.live && <LiveApprovalDetail key={selected.key} workspaceId={selected.live.workspaceId} approval={selected.live.approval}
                missed={selected.live.missed}
                now={now} onDecided={result => {
                  const decided = selected;
                  setNotice(liveNotice(result, decided.agent, decided.title, decided.live!.approval.kind === 'handoff', t));
                  void liveInbox.refetch();
                }} />}
              {selected.rules && <LiveRulesDetail key={selected.key} workspaceId={selected.rules.workspaceId} />}
              {selected.weekly && <WeeklyBody row={selected.weekly} />}
              {selected.comments && <CommentsBody row={selected.comments} />}
            </div>
          </> : <p className="inbox-none ui-secondary">{t('inbox.pick')}</p>}
        </section>
      </div>
    </>}
  </section>;
}
