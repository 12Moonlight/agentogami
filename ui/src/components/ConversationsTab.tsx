import { StreamingMarkdown } from './ui/StreamingMarkdown';
import { CalendarClock, CircleAlert, CircleCheck, Flag, FlaskConical, Frown, Hourglass, SlidersHorizontal, Tag, ThumbsDown, ThumbsUp, UserRound, Webhook, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ApiFixError } from '../api/client';
import { outcomes, readConversation, readConversations, type ConversationQuery, type ConversationSource, type Outcome } from '../api/conversationsClient';
import type { AgentEstimate, ConversationSourceState, RatingOut, StudioRow, StudioTurn, VisitorOut } from '../api/generated';
import { useLiveView } from './LivePanel';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { Badge, Button, EmptyState, ErrorState, Field, Loader, SegmentedControl } from './ui/primitives';
import { hasMessage, useLanguage, useText, type MessageKey } from '../i18n';
import { useNumber } from './hostPhrases';
import { TurnCalls } from './TurnCalls';
import { SourceChips } from './AnswerTrace';
import { ImportCard } from './cards/ImportCard';
import { useDownloadView } from '../hooks/useDownloadView';
import { ConversationsStrip } from './ConversationsStrip';
import { useCost, useDuration, type PaysIn } from './conversationMoney';
import { TeachAgent } from './TeachAgent';
import { useTags } from './TagSettings';
import { tagName, type ConversationTagOut } from '../api/tagsClient';
import './ConversationsTab.css';
import '../chat/bidi.css';

/** 05.58 / , redesigned as an inbox by  (the Studio redesign's slice 8, the owner's option C of 2026-11-29): the
 * conversations of this agent, live and test, newest first, under a numbers strip. A row says what happened in one line (the first
 * question and its outcome, from records), whether people were unhappy (what they did) and, apart and labelled, the agent's own guess.
 * Five chips, one search, the other filters behind one Filters button with a count. The open conversation has one primary action,
 * "Teach the agent" (TeachAgent.tsx). The host owns every row, count and state: nothing here ranks, filters or rewrites them. A
 * customer's comment arrives as `untrusted_comment` and is only ever shown as quoted text. A hand-off stays as today: the row and the
 * conversation say it waits for the client's team, who answer outside the chat, and link to Needs you. */

const chips = ['all', 'solved', 'unhappy', 'handed_off', 'test'] as const;
type Chip = typeof chips[number];
const chipQuery: Record<Chip, ConversationQuery> = {
  all: {}, solved: { source: 'live', outcome: 'solved' }, unhappy: { source: 'live', outcome: 'unhappy' },
  handed_off: { source: 'live', outcome: 'handed_off' }, test: { source: 'test' },
};
const languages = ['fa', 'en', 'other'] as const;
const channels = ['widget', 'api', 'schedule', 'webhook', 'test'] as const;
const ratingsFilter = ['any', 'down', 'flag', 'up'] as const;
type Filters = { chip: Chip; from: string; to: string; language: '' | typeof languages[number]; channel: '' | typeof channels[number];
  rating: '' | typeof ratingsFilter[number]; unsure: boolean; tag: string };
const noFilters: Filters = { chip: 'all', from: '', to: '', language: '', channel: '', rating: '', unsure: false, tag: '' };
const SEARCH_DELAY_MS = 300;
const ratingMarks = { up: <ThumbsUp aria-hidden="true" />, down: <ThumbsDown aria-hidden="true" />, flag: <Flag aria-hidden="true" /> } as const;
type Picked = { source: ConversationSource; sessionId: string; outcome?: StudioRow['outcome'] };
/** the list a number opens (`?outcome=…&from=…&to=…`, with `feedback=up|down` or `signal=unsure`): the live visitors'
 * conversations of exactly that count. Anything that is not one of these values is ignored. */
type Linked = { outcome: Outcome; feedback?: 'up' | 'down'; signal?: 'unsure'; from: string; to: string };
const DAY = /^\d{4}-\d{2}-\d{2}$/;
function linkedOf(search: string): Linked | null {
  const params = new URLSearchParams(search);
  const outcome = params.get('outcome');
  if (!outcome || !(outcomes as readonly string[]).includes(outcome)) return null;
  const feedback = params.get('feedback');
  const day = (name: string) => { const value = params.get(name) ?? ''; return DAY.test(value) ? value : ''; };
  return { outcome: outcome as Outcome, from: day('from'), to: day('to'),
    ...(feedback === 'up' || feedback === 'down' ? { feedback } : {}), ...(params.get('signal') === 'unsure' ? { signal: 'unsure' as const } : {}) };
}
/** The name of the count a linked list shows. */
export function linkedKey(linked: Pick<Linked, 'outcome' | 'feedback' | 'signal'>): MessageKey {
  if (linked.feedback) return `numbers.row.thumbs_${linked.feedback}` as MessageKey;
  if (linked.signal) return 'numbers.row.unsure' as MessageKey;
  if (linked.outcome === 'solved' || linked.outcome === 'unhappy') return `conversations.strip.${linked.outcome}` as MessageKey;
  return (linked.outcome === 'all' ? 'numbers.row.conversations' : `numbers.row.${linked.outcome}`) as MessageKey;
}

/** The note for a source that cannot be read: by the host's reason code in the person's language, else the host's own English
 * sentence, else a plain line. It is a calm note, never an error. */
function useSourceNote(stopped: boolean): (source: ConversationSource, state: ConversationSourceState) => string {
  const t = useText();
  return (source, state) => {
    // a stopped agent was live: its customers' chats are kept, and cannot be read until it runs again (not "not live yet")
    const key = `conversations.${source}.${source === 'live' && state.reason === 'not_live' && stopped ? 'stopped' : state.reason}`;
    if (state.reason && hasMessage(key)) return t(key);
    return state.message || t('conversations.unavailable');
  };
}

function useWhen(): (iso: string) => string {
  const { language } = useLanguage();
  return iso => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(language === 'en' ? undefined : language);
  };
}

/** "2 hours ago" in the person's language (the list's time; the exact time is the element's `dateTime` and its title). */
function useAgo(): (iso: string) => string {
  const { language } = useLanguage();
  return iso => {
    const then = new Date(iso).getTime();
    if (Number.isNaN(then)) return iso;
    const seconds = Math.round((then - Date.now()) / 1000);
    const format = new Intl.RelativeTimeFormat(language === 'en' ? 'en' : language, { numeric: 'auto' });
    for (const [unit, size] of [['year', 31_536_000], ['month', 2_592_000], ['week', 604_800], ['day', 86_400], ['hour', 3600], ['minute', 60]] as const)
      if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
    return format.format(0, 'minute');
  };
}

const phone = () => typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 599.98px)').matches;

export function ConversationsTab({ workspaceId, onAsk }: { workspaceId: string; onAsk: (request: string) => void }) {
  const t = useText();
  // an agent whose download was built may run on the client's own server, where its conversations stay: the empty state says so
  const selfRun = useDownloadView(workspaceId).data?.status === 'ready';
  const revision = useApiAuthRevision();
  const note = useSourceNote(useLiveView(workspaceId).data?.status === 'stopped');
  const location = useLocation();
  const [linked, setLinked] = useState<Linked | null>(() => linkedOf(location.search));
  const [filters, setFilters] = useState<Filters>(() => linked ? { ...noFilters, from: linked.from, to: linked.to } : noFilters);
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<Picked | null>(null);
  const [view, setView] = useState<'list' | 'detail'>('list');   // on a phone only one of the two is shown
  const root = useRef<HTMLElement>(null);
  const touched = useRef(false);
  // the webhook panel opens one delivery's run here (`?open_run=<run id>`): the list asks for that run's conversation and opens it.
  const openRun = new URLSearchParams(location.search).get('open_run');
  const [run, setRun] = useState<string | null>(openRun && /^[A-Za-z0-9_-]{1,128}$/.test(openRun) ? openRun : null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setQ(search.trim()), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [search]);
  // On a phone the screen changes under the person: put the keyboard and screen-reader focus where the new screen starts.
  useEffect(() => {
    if (!touched.current) { touched.current = true; return; }
    if (!phone()) return;
    root.current?.querySelector<HTMLElement>(view === 'detail' ? '.conversations-detail-title' : '.conversations-row[aria-current="true"]')?.focus();
  }, [view]);

  const query: ConversationQuery = { ...chipQuery[filters.chip], from: filters.from || undefined, to: filters.to || undefined,
    language: filters.language || undefined, channel: filters.channel || undefined, q: q || undefined,
    feedback: filters.rating || undefined, ...(filters.unsure ? { signal: 'unsure' as const } : {}), tag: filters.tag || undefined,
    ...(run ? { source: 'live' as const, run } : {}),
    ...(linked ? { source: 'live' as const, outcome: linked.outcome, feedback: linked.feedback, signal: linked.signal } : {}) };
  const list = useInfiniteQuery({
    queryKey: ['conversations', 'list', revision, workspaceId, query], retry: false, placeholderData: keepPreviousData,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => readConversations(workspaceId, query, pageParam, signal),
    getNextPageParam: page => page.next_cursor ?? undefined,
  });
  const rows = list.data?.pages.flatMap(page => page.items) ?? [];
  const first = list.data?.pages[0];
  // The Filters button's count: what is set behind it (the chips and the search are on screen already).
  const inUse = [filters.from, filters.to, filters.language, filters.channel, filters.rating, filters.unsure].filter(Boolean).length;
  const filtered = filters.chip !== 'all' || inUse > 0 || Boolean(q || run || linked || filters.tag);
  const tagList = useTags(workspaceId).data?.tags;
  // Proof round 2, item 10: a team agent's conversations happen in its team chat, with the person's own team signed in
  const team = useLiveView(workspaceId).data?.audience === 'internal';   // the client's list, removed tags kept (marked) so old rows keep a name
  const liveNote = first && filters.chip !== 'test' && first.live.state === 'unavailable' ? note('live', first.live) : null;
  const testNote = first && first.test.state === 'unavailable' ? note('test', first.test) : null;
  const staffOnly = list.error instanceof ApiFixError && list.error.status === 403;
  const unsure = filters.unsure || linked?.signal === 'unsure';
  const change = (patch: Partial<Filters>) => setFilters(current => ({ ...current, ...patch }));
  const clear = () => { setFilters(noFilters); setSearch(''); setQ(''); setRun(null); setLinked(null); };
  const runRow = run && list.data ? list.data.pages[0]?.items[0] : undefined;
  useEffect(() => {
    if (runRow && picked === null) { setPicked({ source: runRow.source, sessionId: runRow.session_id, outcome: runRow.outcome }); setView('detail'); }
  }, [runRow, picked]);
  const choose = (row: StudioRow) => { setPicked({ source: row.source, sessionId: row.session_id, outcome: row.outcome }); setView('detail'); };
  // A list opened from a number shows its chip pressed when one names exactly it; any chip press leaves the linked list.
  const chipShown: Chip | undefined = linked ? (!linked.feedback && !linked.signal && (chips as readonly string[]).includes(linked.outcome)
    ? linked.outcome as Chip : undefined) : filters.chip;

  return <section className="conversations-tab" ref={root} aria-label={t('tab.conversations')} data-view={view}>
    <ConversationsStrip workspaceId={workspaceId} />
    <div className="conversations-filters">
      <div className="conversations-toolbar">
        <SegmentedControl label={t('conversations.chips.label')} className="conversations-chips" value={chipShown}
          options={chips.map(chip => ({ value: chip, label: t(`conversations.chip.${chip}` as MessageKey) }))}
          onChange={chip => { setLinked(null); change({ chip, ...(linked ? { from: '', to: '' } : {}) }); }} />
        <div className="conversations-find">
          <Field label={t('conversations.search')} className="conversations-search">{id =>
            <input id={id} type="search" dir="auto" maxLength={200} value={search} onChange={event => setSearch(event.target.value)} />}</Field>
          <Button className="conversations-filter-button" aria-expanded={filtersOpen} aria-controls="conversations-more-filters"
            onClick={() => setFiltersOpen(open => !open)}>
            <SlidersHorizontal aria-hidden="true" strokeWidth={1.75} />{inUse > 0 ? t('conversations.filtersCount', { n: inUse }) : t('conversations.filters')}</Button>
        </div>
      </div>
      <TagChips tags={tagList} counts={first?.tag_counts} searching={Boolean(q)} value={filters.tag}
        settings={`/workspaces/${encodeURIComponent(workspaceId)}/agent/settings`} onChange={tag => change({ tag })} />
      <div id="conversations-more-filters" className="conversations-fields" hidden={!filtersOpen}>
        <Field label={t('conversations.from')}>{id =>
          <input id={id} type="date" value={filters.from} max={filters.to || undefined} onChange={event => change({ from: event.target.value })} />}</Field>
        <Field label={t('conversations.to')}>{id =>
          <input id={id} type="date" value={filters.to} min={filters.from || undefined} onChange={event => change({ to: event.target.value })} />}</Field>
        <Field label={t('conversations.language')}>{id =>
          <select id={id} value={filters.language} onChange={event => change({ language: event.target.value as Filters['language'] })}>
            <option value="">{t('conversations.any')}</option>
            {languages.map(code => <option key={code} value={code}>{t(`conversations.language.${code}` as MessageKey)}</option>)}
          </select>}</Field>
        <Field label={t('conversations.channel')}>{id =>
          <select id={id} value={filters.channel} onChange={event => change({ channel: event.target.value as Filters['channel'] })}>
            <option value="">{t('conversations.any')}</option>
            {channels.map(code => <option key={code} value={code}>{t(`conversations.channel.${code}` as MessageKey)}</option>)}
          </select>}</Field>
        <Field label={t('conversations.rating')}>{id =>
          <select id={id} value={filters.rating} onChange={event => change({ rating: event.target.value as Filters['rating'] })}>
            <option value="">{t('conversations.any')}</option>
            {ratingsFilter.map(code => <option key={code} value={code}>{t(`conversations.rating.filter.${code}` as MessageKey)}</option>)}
          </select>}</Field>
        <label className="conversations-check"><input type="checkbox" checked={filters.unsure} onChange={event => change({ unsure: event.target.checked })} />
          {t('conversations.unsure.filter')}</label>
        {inUse > 0 && <Button variant="quiet" onClick={() => setFilters(current => ({ ...noFilters, chip: current.chip }))}>{t('conversations.clear')}</Button>}
      </div>
    </div>
    <div className="conversations-layout">
      <div className="conversations-list-pane" aria-busy={list.isFetching}>
        {linked && <p role="status" className="conversations-linked"><span>{t('conversations.linked', { what: t(linkedKey(linked)) })}</span>
          <Button onClick={() => setLinked(null)}>{t('conversations.linkedClear')}</Button></p>}
        {unsure && <Unsure rows={rows} more={list.hasNextPage} />}
        {liveNote && <p role="status" className="conversations-note">{liveNote}</p>}
        {filters.tag && first?.live_tags === false && <p role="status" className="conversations-note">{t('conversations.tags.restart')}</p>}
        {testNote && <p role="status" className="conversations-note">{testNote}</p>}
        {/* an agent served before the inbox sends rows without an outcome: say once how to see it, never guess one */}
        {rows.some(row => row.source === 'live' && (row.channel === 'widget' || row.channel === 'api') && row.outcome == null)
          && <p role="status" className="conversations-note">{t('conversations.outcome.restart')}</p>}
        {list.isError && !list.data
          ? <ErrorState title={t('conversations.error')} description={staffOnly ? t('conversations.staffOnly') : t('conversations.errorText')}>
            {!staffOnly && <Button onClick={() => void list.refetch()}>{t('conversations.retry')}</Button>}</ErrorState>
          : !list.data ? <Loader label={t('conversations.loading')} />
            : rows.length === 0 ? (chipShown !== 'test' && chipShown !== 'all' && liveNote ? null
              // a gap is not a zero. An agent that estimates nothing, or one that cannot say, is said as that.
              : unsure && first?.signals !== true ? <EmptyState title={t(first?.signals === false ? 'conversations.unsure.off' : 'conversations.unsure.unknown')}
                description={t(first?.signals === false ? 'conversations.unsure.offText' : 'conversations.unsure.unknownText')} />
              : unsure && inUse === 1 && filters.chip === 'all' ? <EmptyState title={t('conversations.unsure.empty')} description={t('conversations.unsure.emptyText')} />
              : <EmptyState title={t('conversations.empty')} description={filtered ? t('conversations.emptyFiltered') : selfRun ? t('conversations.container.text') : t('conversations.emptyText')}>
                {filtered ? <Button onClick={clear}>{t('conversations.clear')}</Button>
                  // one way to make the first one: try the agent (its try-outs are listed here as Test)
                  : !selfRun && <Link className="ui-button ui-button--secondary" to={`/workspaces/${encodeURIComponent(workspaceId)}/agent/try`}>{t('conversations.emptyTry')}</Link>}</EmptyState>)
              : <ul className="conversations-list" aria-label={t('tab.conversations')}>{rows.map(row =>
                <li key={`${row.source}:${row.session_id}`}><Row row={row} team={team} tags={tagList ?? []} picked={picked?.source === row.source && picked.sessionId === row.session_id}
                  paysIn={first?.pays_in ?? 'currency'} currency={first?.currency ?? null} onPick={() => choose(row)} /></li>)}</ul>}
        {list.hasNextPage && <Button disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
          {list.isFetchingNextPage ? t('conversations.moreLoading') : t('conversations.more')}</Button>}
        {list.isFetchNextPageError && <p role="alert">{t('conversations.moreFailed')}</p>}
        <ImportCard workspaceId={workspaceId} />
      </div>
      <div className="conversations-detail-pane">
        {picked === null ? <EmptyState title={t('conversations.choose')} description={t('conversations.chooseText')} />
          : <Detail key={`${picked.source}:${picked.sessionId}`} workspaceId={workspaceId} team={team} picked={picked} tags={tagList ?? []} onAsk={onAsk} onBack={() => setView('list')} />}
      </div>
    </div>
  </section>;
}

type Shown = { key: string; icon: LucideIcon; tone: 'success' | 'warning' | 'danger' | 'neutral' | 'brand' };
/** What a row's one line says, from records only: an unhappy visitor first (what people did), then the outcome; a test chat, a
 * schedule's or a webhook's run says what it is; an agent served before the inbox says nothing it cannot know. */
function shownOf(row: Pick<StudioRow, 'source' | 'channel' | 'outcome' | 'unhappy'>): Shown | null {
  if (row.source === 'test') return { key: 'conversations.outcome.test', icon: FlaskConical, tone: 'brand' };
  if (row.channel === 'schedule') return { key: 'conversations.outcome.schedule', icon: CalendarClock, tone: 'neutral' };
  if (row.channel === 'webhook') return { key: 'conversations.outcome.webhook', icon: Webhook, tone: 'neutral' };
  if (row.unhappy) return { key: 'conversations.outcome.unhappy', icon: Frown, tone: 'warning' };
  switch (row.outcome) {
    case 'answered': return { key: 'conversations.outcome.solved', icon: CircleCheck, tone: 'success' };
    case 'handed_off': return { key: 'conversations.outcome.handed_off', icon: UserRound, tone: 'neutral' };
    case 'not_picked_up': return { key: 'conversations.outcome.not_picked_up', icon: UserRound, tone: 'warning' };
    case 'failed': return { key: 'conversations.outcome.failed', icon: CircleAlert, tone: 'danger' };
    case 'unfinished': return { key: 'conversations.outcome.unfinished', icon: Hourglass, tone: 'neutral' };
    default: return null;
  }
}

function Row({ row, team, tags, picked, paysIn, currency, onPick }: { row: StudioRow; team: boolean; tags: ReadonlyArray<ConversationTagOut>; picked: boolean; paysIn: PaysIn; currency: string | null; onPick: () => void }) {
  const t = useText();
  const num = useNumber();
  const costOf = useCost();
  const duration = useDuration();
  // what it cost the client and how long its answers took, from records; a test chat's cost is in the Studio's own currency
  const cost = costOf({ credits: row.credits, micro: row.cost_micro, currency: row.source === 'live' ? currency : null, paysIn });
  const when = useWhen();
  const ago = useAgo();
  const counts = ([['up', row.up], ['down', row.down], ['flag', row.flag]] as const).filter(([, n]) => n > 0);
  const shown = shownOf(row);
  const Icon = shown?.icon;
  const outcomeText = shown ? t(shown.key as MessageKey) : t('conversations.outcome.unknown');
  return <button type="button" className="conversations-row" aria-current={picked ? 'true' : undefined} onClick={onPick}
    data-tone={shown?.tone ?? 'unknown'}>
    <span className="conversations-row-icon" aria-hidden="true">{Icon ? <Icon strokeWidth={1.75} /> : <Hourglass strokeWidth={1.75} />}</span>
    <span className="conversations-row-main">
      <span className="conversations-row-top">
        {(row.channel === 'schedule' || row.channel === 'webhook') && row.label
          ? <span dir="auto" className="bidi-auto conversations-preview">{t(`conversations.kind.${row.channel}`, { name: row.label })}</span>
          : <span dir="auto" className="bidi-auto conversations-preview">{row.preview || t('conversations.noPreview')}</span>}
        <time className="conversations-ago" dateTime={row.last_active} title={when(row.last_active)}>{ago(row.last_active)}</time>
      </span>
      <span className="conversations-summary">
        <span className="conversations-outcome">{outcomeText}</span>
        {row.reply_ms != null && <span className="conversations-fact">{t('conversations.reply.row', { time: duration(row.reply_ms) })}</span>}
        {cost && <span className="conversations-fact">{cost}</span>}
        {row.sentiment && <span className="conversations-guess">{t('conversations.guess', {
          mood: t(`conversations.estimate.sentiment.${row.sentiment}` as MessageKey) })}</span>}
      </span>
      {(row.tags ?? []).length > 0 && <TagNames ids={row.tags ?? []} tags={tags} />}
      <span className="conversations-meta">
        <Source row={row} team={team} />
        <span>{t(row.turns === 1 ? 'conversations.turns.one' : 'conversations.turns.other', { n: row.turns })}</span>
        {counts.map(([kind, n]) => <span key={kind} role="img" aria-label={t(`conversations.count.${kind}` as MessageKey, { n })}>{ratingMarks[kind]} {num(n)}</span>)}
        {(row.unsure ?? 0) > 0 && <span className="conversations-unsure">{t('conversations.unsure.row', { n: num(row.unsure ?? 0) })}</span>}
        <Visitor visitor={row.visitor} team={team} />
      </span>
    </span>
  </button>;
}

/** what the "Agent unsure" list is, in words, and how many answers it holds (counted from the rows the host sent; with
 * more pages to load it says "so far"). */
function Unsure({ rows, more }: { rows: StudioRow[]; more: boolean }) {
  const t = useText();
  const num = useNumber();
  const answers = rows.reduce((sum, row) => sum + (row.unsure ?? 0), 0);
  return <div className="conversations-unsure-head" role="note">
    <p className="conversations-label">{t('conversations.unsure.title')}</p>
    <p className="conversations-note">{t('conversations.unsure.about')}</p>
    {rows.length > 0 && <p className="conversations-note">{t(more ? 'conversations.unsure.countMore' : 'conversations.unsure.count',
      { answers: num(answers), conversations: num(rows.length) })}</p>}
  </div>;
}

/** the three values the agent wrote about its own answer, in words, labelled as its own estimate (never a score). */
function Estimate({ estimate, tags, silenceHandedOff = false }: { estimate: AgentEstimate; tags: ReadonlyArray<ConversationTagOut>; silenceHandedOff?: boolean }) {
  const t = useText();
  const topic = estimate.topic ? tagName(tags, estimate.topic) : null;
  // The agent's word "handed to a person" is its own guess. When the records say nobody was handed this chat (the row's outcome comes from
  // hand-off cards), the line leaves that word out, so it never contradicts the row.
  const line = silenceHandedOff && estimate.resolved === 'handed_off' ? 'conversations.estimate.lineNoHandoff' : 'conversations.estimate.line';
  return <p className="conversations-estimate"><span className="conversations-label">{t('conversations.estimate.label')}</span>{' '}
    {t(line, {
      confidence: t(`conversations.estimate.confidence.${estimate.confidence}` as MessageKey),
      resolved: t(`conversations.estimate.resolved.${estimate.resolved}` as MessageKey),
      sentiment: t(`conversations.estimate.sentiment.${estimate.sentiment}` as MessageKey) })}
    {topic && <> <span dir="auto" className="bidi-auto">{t('conversations.estimate.topic', {
      name: topic.removed ? t('conversations.tags.removed', { name: topic.label }) : topic.label })}</span></>}</p>;
}

/** The badge that says where a conversation happened. A Studio test chat is marked "Test". */
function Source({ row, team }: { row: { source: 'live' | 'test'; channel: StudioRow['channel'] }; team: boolean }) {
  const t = useText();
  const channel = row.source === 'test' ? 'test' : team && row.channel === 'widget' ? 'team' : row.channel;
  return <Badge tone={row.source === 'test' ? 'brand' : 'neutral'}>{t(`conversations.channel.${channel}` as MessageKey)}</Badge>;
}

/** Signed in or not, and the short keyed id the host sends: nothing else about a visitor is shown, and a test chat has none. */
function Visitor({ visitor, team }: { visitor: VisitorOut; team: boolean }) {
  const t = useText();
  if (visitor.kind === 'none') return null;
  // a team chat is the person's own team, signed in: no keyed id to read
  if (team && visitor.kind === 'signed') return <span>{t('conversations.visitor.team')}</span>;
  return <span>{t(visitor.kind === 'signed' ? 'conversations.visitor.signed' : 'conversations.visitor.not_signed')}
    {visitor.id ? <> <code dir="ltr" className="conversations-visitor-id">{visitor.id}</code></> : null}</span>;
}

function Detail({ workspaceId, team, picked, tags, onAsk, onBack }: { workspaceId: string; team: boolean; picked: Picked; tags: ReadonlyArray<ConversationTagOut>; onAsk: (request: string) => void; onBack: () => void }) {
  const t = useText();
  const when = useWhen();
  const ago = useAgo();
  const note = useSourceNote(useLiveView(workspaceId).data?.status === 'stopped');
  const revision = useApiAuthRevision();
  const detail = useQuery({ queryKey: ['conversations', 'one', revision, workspaceId, picked.source, picked.sessionId], retry: false,
    queryFn: ({ signal }) => readConversation(workspaceId, picked.source, picked.sessionId, signal) });
  const conversation = detail.data?.conversation ?? null;
  const gone = detail.error instanceof ApiFixError && detail.error.status === 404;
  // The row it was opened from carries its outcome (records only): a hand-off says who can act, and where.
  const handed = conversation !== null && (picked.outcome === 'handed_off' || picked.outcome === 'not_picked_up');
  return <article className="conversations-detail" aria-label={t('conversations.detail')} aria-busy={detail.isFetching}>
    <div className="conversations-detail-head">
      <Button variant="quiet" className="conversations-back" onClick={onBack}>{t('conversations.back')}</Button>
      <h3 tabIndex={-1} className="conversations-detail-title">{t('conversations.detail')}</h3>
    </div>
    {detail.isError ? <ErrorState title={t('conversations.detail.error')} description={gone ? t('conversations.detail.gone') : undefined}>
      {!gone && <Button onClick={() => void detail.refetch()}>{t('conversations.retry')}</Button>}</ErrorState>
      : !detail.data ? <Loader label={t('conversations.detail.loading')} />
        : conversation === null ? <p role="status" className="conversations-note">{detail.data.state.state === 'unavailable'
          ? note(picked.source, detail.data.state) : t('conversations.unavailable')}</p>
          : <>
            {(conversation.channel === 'schedule' || conversation.channel === 'webhook') && conversation.label &&
              <p dir="auto" className="bidi-auto conversations-kind">{t(`conversations.kind.${conversation.channel}`, { name: conversation.label })}</p>}
            <p className="conversations-meta">
              <Source row={conversation} team={team} />
              {/* Re-score item 6: when in words ("yesterday"); the exact time is the element's title and dateTime */}
              <time dateTime={conversation.started} title={when(conversation.started)}>{t('conversations.started', { when: ago(conversation.started) })}</time>
              <span>{t(conversation.total_turns === 1 ? 'conversations.turns.one' : 'conversations.turns.other', { n: conversation.total_turns })}</span>
              <Visitor visitor={conversation.visitor} team={team} />
            </p>
            {/* Human takeover stays as today: the request waits for the client's team in Needs you; they answer outside the chat. */}
            {handed && <p role="note" className="conversations-handed"><UserRound aria-hidden="true" strokeWidth={1.75} />
              <span>{t('conversations.handed')}</span> <Link to="/inbox">{t('conversations.handedOpen')}</Link></p>}
            {conversation.truncated && <p className="conversations-note">{t('conversations.truncated', { shown: conversation.turns.length, total: conversation.total_turns })}</p>}
            <TeachAgent workspaceId={workspaceId} source={picked.source} sessionId={picked.sessionId} turns={conversation.turns}
              note={state => note(picked.source, state)} onAsk={onAsk} />
            <ol className="conversations-turns" aria-label={t('conversations.turns.label')}>{conversation.turns.map(turn =>
              <li key={turn.run_id} className="conversations-turn">
                <Turn turn={turn} tags={tags} started={conversation.channel === 'schedule' || conversation.channel === 'webhook'}
                  silenceHandedOff={picked.source === 'live' && !handed} />
                <TurnCalls workspaceId={workspaceId} source={picked.source} sessionId={picked.sessionId} runId={turn.run_id} sourceCount={turn.sources.length} />
              </li>)}</ol>
          </>}
  </article>;
}

const turnStates = { working: 'conversations.state.working', waiting: 'conversations.state.waiting', failed: 'conversations.state.failed' } as const;
const reviewStates = { new: 'conversations.review.new', drafted: 'conversations.review.drafted', promoted: 'conversations.review.promoted',
  dropped: 'conversations.review.dropped' } as const;

/** One exchange. A run the agent started by itself (a schedule, a webhook) is one exchange too: the instruction it was given, then for a
 * webhook what the other system sent, shown apart as data (text in a code block, never markup), then the answer. */
function Turn({ turn, tags, started = false, silenceHandedOff = false }: { turn: StudioTurn; tags: ReadonlyArray<ConversationTagOut>; started?: boolean; silenceHandedOff?: boolean }) {
  const t = useText();
  return <>
    <div className="conversations-asked" data-started={started || undefined}>
      <p className="conversations-label">{t(started ? 'conversations.instruction' : 'conversations.question')}</p>
      <p dir="auto" className="bidi-auto conversations-text">{turn.question}</p>
    </div>
    {typeof turn.data === 'string' && <div className="conversations-data" role="group" aria-label={t('conversations.data')}>
      <p className="conversations-label">{t('conversations.data')}</p>
      <pre dir="ltr"><code>{turn.data}</code></pre>
      <p className="conversations-note">{t('conversations.dataNote')}</p>
    </div>}
    <p className="conversations-label">{t('conversations.answer')}
      {turn.state !== 'done' && <> <Badge mark tone={turn.state === 'failed' ? 'danger' : 'neutral'}>{t(turnStates[turn.state])}</Badge></>}</p>
    {/* The agent's answer is shown rendered, as the chat page shows it (proof round 1); markup is off (StreamingMarkdown: html false) */}
    {turn.answer !== '' && <div dir="auto" className="bidi-auto conversations-text conversations-answer"><StreamingMarkdown text={turn.answer} /></div>}
    {turn.agent_estimate && <Estimate estimate={turn.agent_estimate} tags={tags} silenceHandedOff={silenceHandedOff} />}
    {/* Where the answer came from, as chips (the trace's look); a link only for an http(s) address, else plain text. */}
    <SourceChips sources={turn.sources} label={t('conversations.sources')} />
    {turn.ratings.length > 0 && <ul className="conversations-ratings" aria-label={t('conversations.ratings')}>
      {turn.ratings.map((rating, index) => <Rating key={`${index}:${rating.at}`} rating={rating} />)}</ul>}
    {turn.review_state && <p><Badge tone="neutral">{t(reviewStates[turn.review_state])}</Badge></p>}
  </>;
}

/** A rating and who gave it. The comment is another person's text: quoted, labelled as theirs and as not an instruction, and set
 * as text (a React child), so markup in it is shown as characters and nothing in it is ever acted on or sent anywhere. */
function Rating({ rating }: { rating: RatingOut }) {
  const t = useText();
  const comment = typeof rating.untrusted_comment === 'string' && rating.untrusted_comment.trim() !== '' ? rating.untrusted_comment : null;
  return <li className="conversations-rating">
    <span className="conversations-rating-line"><span aria-hidden="true">{ratingMarks[rating.rating]}</span>{' '}
      {t(`conversations.rating.${rating.rating}` as MessageKey)} · {t(`conversations.giver.${rating.giver}` as MessageKey)}</span>
    {comment !== null && <blockquote className="conversations-quote">
      <p className="conversations-quote-label">{t(rating.giver === 'staff' ? 'conversations.comment.staff' : 'conversations.comment.customer')}</p>
      <p dir="auto" className="bidi-auto conversations-quote-text">{comment}</p>
    </blockquote>}
  </li>;
}

/** the agent's tags on a row, in the client's own names; a tag since removed keeps its name, marked removed. They are the
 * agent's labelled opinion (from its client's closed list), never a measurement. */
function TagNames({ ids, tags }: { ids: ReadonlyArray<string>; tags: ReadonlyArray<ConversationTagOut> }) {
  const t = useText();
  const names = ids.map(id => { const found = tagName(tags, id); return found.removed ? t('conversations.tags.removed', { name: found.label }) : found.label; });
  return <span className="conversations-tags" title={t('conversations.tags.row', { names: names.join(', ') })}>
    <Tag aria-hidden="true" strokeWidth={1.75} />
    {names.map((name, index) => <span key={ids[index]} dir="auto" className="conversations-tag" data-removed={tagName(tags, ids[index]).removed || undefined}>{name}</span>)}
  </span>;
}

/** one chip per tag of the client's list (removed tags are not offered), each with the count of exactly the list it opens:
 * the host counts it from records for the filters on screen. No count while a search is on (the host cannot count it exactly). */
function TagChips({ tags, counts, searching, value, settings, onChange }: {
  tags: ReadonlyArray<ConversationTagOut> | undefined; counts: Readonly<Record<string, number>> | null | undefined; searching: boolean;
  value: string; settings: string; onChange: (tag: string) => void;
}) {
  const t = useText();
  const num = useNumber();
  if (tags === undefined) return null;
  const live = tags.filter(tag => !tag.removed);
  return <div className="conversations-tag-row" role="group" aria-label={t('conversations.tags.label')}>
    <span className="conversations-label">{t('conversations.tags.label')}</span>
    {live.length === 0 ? <span className="conversations-note">{t('conversations.tags.none')}</span>
      : <>{value && <button type="button" className="conversations-tag-chip" onClick={() => onChange('')}>{t('conversations.tags.all')}</button>}
        {live.map(tag => <button type="button" key={tag.id} className="conversations-tag-chip" aria-pressed={value === tag.id} title={tag.meaning || undefined}
          onClick={() => onChange(value === tag.id ? '' : tag.id)}>
          <span dir="auto">{tag.label}</span>{counts && !searching && <span className="conversations-tag-count">{num(counts[tag.id] ?? 0)}</span>}
        </button>)}</>}
    {searching && live.length > 0 && <span className="conversations-note">{t('conversations.tags.uncounted')}</span>}
    <Link to={settings} className="conversations-tag-edit">{t('conversations.tags.edit')}</Link>
  </div>;
}
