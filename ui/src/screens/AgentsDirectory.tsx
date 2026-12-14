import { useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Bot, Plus } from 'lucide-react';
import { homeClient } from '../api/homeClient';
import { readNext } from '../api/nextClient';
import type { AgentHome } from '../api/generated';
import { AgentHomeCard, homeState } from '../components/AgentHomeCard';
import { CopyOffers } from '../components/CopyOffers';
import { isAuthFailure, SignInNeeded } from '../components/SignInNeeded';
import { useNumber } from '../components/hostPhrases';
import { Button, EmptyState, ErrorState, Loader } from '../components/ui/primitives';
import { useApiAuthRevision } from '../hooks/useApiAuthRevision';
import { useAuth, useReadsAllowed } from '../hooks/useAuth';
import { useCreateAgent } from '../hooks/useCreateAgent';
import { useText } from '../i18n';
import './AgentsDirectory.css';

type AgentHomeItem = AgentHome['agents'][number];
type StatusFilter = 'all' | 'live' | 'needs' | 'draft';
const PAGE_SIZE = 24;
const NEXT_PROBE_CAP = 12;

function matchesStatus(agent: AgentHomeItem, filter: StatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'live') return agent.status === 'live';
  if (filter === 'needs') return agent.status === 'needs_you' || agent.status === 'ready';
  return agent.status === 'draft' || agent.status === 'building';
}

export function AgentsDirectory() {
  const t = useText();
  const num = useNumber();
  const revision = useApiAuthRevision();
  const { createNewAgent, creating } = useCreateAgent(revision);
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);

  // Final pass round 7: the list is an owner's and a builder's read. It waits for the session (a team member's page is their own team
  // page, which the shell shows once the session says so), so a member's /agents never asks for it and is never refused.
  const reads = useReadsAllowed();
  const { member } = useAuth();
  const agents = useQuery({
    queryKey: ['agent-home', revision],
    enabled: reads.allowed && !member,
    queryFn: ({ signal }) => homeClient.read(signal),
    retry: false,
  });
  const list = agents.data?.agents ?? [];
  const signedOut = reads.signedOut || (agents.isError && isAuthFailure(agents.error));

  const digest = useQuery({
    queryKey: ['home-digest', revision],
    retry: false,
    staleTime: 30_000,
    enabled: agents.isSuccess && list.length > 0,
    queryFn: ({ signal }) => homeClient.digest('this_week', signal),
  });
  const weekly = new Map(
    (digest.data?.agents ?? [])
      .filter(agent => agent.state === 'measured' && agent.numbers)
      .map(agent => [agent.workspace_id, agent.numbers!.conversations]),
  );

  const needle = query.trim().toLocaleLowerCase();
  const filtered = list.filter(agent => matchesStatus(agent, filter) && (!needle || agent.name.toLocaleLowerCase().includes(needle)));
  const visible = filtered.slice(0, limit);
  const hasMore = filtered.length > visible.length;

  const asked = visible.slice(0, NEXT_PROBE_CAP).filter(agent => agent.status !== 'unavailable');
  const next = useQueries({
    queries: asked.map(agent => ({
      queryKey: ['agent-next', revision, agent.workspace_id],
      retry: false,
      staleTime: 30_000,
      queryFn: ({ signal }: { signal: AbortSignal }) => readNext(agent.workspace_id, signal),
    })),
  });
  const openOf = new Map(asked.map((agent, index) => [agent.workspace_id, next[index]?.data?.open_cards?.[0] ?? null]));
  const stateOfAgent = new Map(asked.map((agent, index) => [agent.workspace_id, homeState(next[index]?.data)]));

  const counts: Record<StatusFilter, number> = {
    all: list.length,
    live: list.filter(agent => matchesStatus(agent, 'live')).length,
    needs: list.filter(agent => matchesStatus(agent, 'needs')).length,
    draft: list.filter(agent => matchesStatus(agent, 'draft')).length,
  };

  const filters: readonly [StatusFilter, 'agentsDir.filter.all' | 'agentsDir.filter.live' | 'agentsDir.filter.needs' | 'agentsDir.filter.draft'][] = [
    ['all', 'agentsDir.filter.all'],
    ['live', 'agentsDir.filter.live'],
    ['needs', 'agentsDir.filter.needs'],
    ['draft', 'agentsDir.filter.draft'],
  ];

  return <section className="agents-dir" aria-label={t('agentsDir.title')}>
    <header className="agents-dir-head">
      <div className="agents-dir-title-group">
        <div className="agents-dir-title-row">
          <h1>{t('agentsDir.title')}</h1>
          {agents.isSuccess && <span className="home-agents-count nums" aria-label={t('home.count', { n: list.length })}>{num(list.length)}</span>}
        </div>
        <p className="ui-secondary">{t('agentsDir.subtitle')}</p>
      </div>
      <Button variant="primary" disabled={creating} aria-busy={creating || undefined} onClick={() => void createNewAgent()}>
        <Plus aria-hidden="true" />{creating ? t('shell.nav.creatingAgent') : t('shell.nav.newAgent')}
      </Button>
    </header>

    {agents.isSuccess && list.length > 0 && <div className="agents-dir-toolbar">
      <div className="agents-dir-filters" role="group" aria-label={t('agentsDir.filterLabel')}>
        {filters.map(([key, labelKey]) => <button key={key} type="button" className="agents-dir-filter-btn"
          aria-pressed={filter === key} onClick={() => { setFilter(key); setLimit(PAGE_SIZE); }}>
          <span>{t(labelKey)}</span>
          <span className="agents-dir-filter-count nums" aria-hidden="true">{num(counts[key])}</span>
        </button>)}
      </div>
      <input type="search" className="agents-dir-search" dir="auto" aria-label={t('home.filter')}
        placeholder={t('home.filter')} value={query} onChange={event => { setQuery(event.target.value); setLimit(PAGE_SIZE); }} />
    </div>}

    {(agents.isLoading || (!reads.allowed && !reads.signedOut)) && <Loader label="Getting your agents" cards />}
    {(agents.isError || reads.signedOut) && (signedOut
      ? <SignInNeeded title={t('home.unavailable')} signedOut={t('home.signedOut')} />
      : <ErrorState title={t('home.unavailable')} description={t('home.unavailable.text')}>
        <Button onClick={() => { void agents.refetch(); }}>{t('home.reload')}</Button>
      </ErrorState>)}

    {agents.isSuccess && agents.data?.copy_enabled && <CopyOffers />}

    {agents.isSuccess && list.length === 0 && <EmptyState icon={Bot} title={t('home.empty')} description={t('homeChat.empty.text')}>
      <Button variant="primary" disabled={creating} onClick={() => void createNewAgent()}>
        <Plus aria-hidden="true" />{t('shell.nav.newAgent')}
      </Button>
    </EmptyState>}

    {agents.isSuccess && list.length > 0 && filtered.length === 0 && <EmptyState icon={Bot} title={t('agentsDir.noMatch')}>
      <Button onClick={() => { setFilter('all'); setQuery(''); setLimit(PAGE_SIZE); }}>{t('agentsDir.clearFilter')}</Button>
    </EmptyState>}

    {agents.isSuccess && visible.length > 0 && <div className="agents-dir-grid">
      {visible.map(agent => <AgentHomeCard key={agent.workspace_id} agent={agent}
        copyEnabled={Boolean(agents.data.copy_enabled)} onRefresh={async () => { await agents.refetch(); }}
        weekly={weekly.get(agent.workspace_id) ?? null} needs={openOf.get(agent.workspace_id) ?? null} state={stateOfAgent.get(agent.workspace_id) ?? null} />)}
    </div>}

    {hasMore && <Button variant="quiet" className="agents-dir-more" onClick={() => setLimit(n => n + PAGE_SIZE)}>{t('home.showMore')}</Button>}
  </section>;
}
